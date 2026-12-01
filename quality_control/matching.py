"""Candidate -> claim retrieval for the matching stage (standard library only).

Above EXHAUSTIVE_LIMIT claims each candidate is compared with its top_k lexically closest
claims only.  "missing" then means "not represented by any retrieved claim"; an exhaustive
audit of a fixed random sample estimates how often that is wrong.
"""
import heapq
import json
import math
import os
import random
import re
from collections import Counter, defaultdict

MATCHING_VERSION = 'qc-matching/2.0.0'
BATCH_CLAIMS = 50
_WORD = re.compile(r'[a-z0-9]+|[Ͱ-Ͽ]+|[㐀-鿿]+')
_GREEK = str.maketrans({'α': ' alpha ', 'β': ' beta ', 'γ': ' gamma ', 'δ': ' delta ', 'κ': ' kappa ', 'ω': ' omega '})
_STOP = frozenset('a an and are as at be been by for from has have in into is it its of on or our that the their '
                  'these this to was we were which with'.split())


def _int(name, default, low, high):
    try:
        value = int(os.environ.get(name, ''))
    except ValueError:
        return default
    return max(low, min(high, value))


def plan(claim_count):
    """Fixed for a run and stored in its report, so a resumed run never mixes two procedures."""
    top_k = _int('QC_MATCH_TOP_K', 50, 10, 500)
    limit = _int('QC_MATCH_EXHAUSTIVE_LIMIT', 200, 0, 100000)
    exhaustive = claim_count <= max(limit, top_k)
    return dict(version=MATCHING_VERSION, mode='exhaustive' if exhaustive else 'retrieval', claims=claim_count,
                top_k=None if exhaustive else top_k,
                audit_sample=0 if exhaustive else _int('QC_MATCH_AUDIT_SAMPLE', 10, 0, 200))


def tokens(text):
    result = []
    for word in _WORD.findall(str(text).casefold().translate(_GREEK)):
        if '㐀' <= word[0] <= '鿿':
            result.extend(word[i:i + 2] for i in range(max(1, len(word) - 1)))
        elif word not in _STOP:
            if len(word) > 4 and word.endswith('ies'):
                word = word[:-3] + 'y'
            elif len(word) > 3 and word.endswith('s') and not word.endswith('ss'):
                word = word[:-1]
            result.append(word)
    return result


class Retriever:
    """BM25 over endpoints, predicate + qualifiers and the cited sentence, with a same-document bonus.

    The bonus orders claims, it never excludes other documents: a fact may be represented by a claim
    from another paper.  Ties keep graph order, so results are deterministic.
    """
    WEIGHTS = dict(endpoints=3.0, relation=1.0, sentence=1.0)

    def __init__(self, claims):
        self.count = len(claims)
        self.documents = defaultdict(set)
        self.index = {name: defaultdict(list) for name in self.WEIGHTS}
        self.lengths = {name: [0] * self.count for name in self.WEIGHTS}
        for i, claim in enumerate(claims):
            refs = claim.get('source_refs') or []
            texts = dict(
                endpoints=_endpoint(claim.get('subject')) + ' ' + _endpoint(claim.get('object')),
                relation=str(claim.get('predicate', '')).replace('_', ' ') + ' ' + _strings(claim.get('qualifiers')),
                sentence=' '.join(str(r.get('sentence', r.get('quote')) or '') for r in refs if isinstance(r, dict)))
            for name, text in texts.items():
                counted = Counter(tokens(text))
                self.lengths[name][i] = sum(counted.values())
                for token, n in counted.items():
                    self.index[name][token].append((i, n))
            for doc in {_document(r) for r in refs} | {claim.get('document_id')}:
                if doc is not None:
                    self.documents[str(doc)].add(i)
        self.mean = {name: (sum(v) / self.count if self.count else 0) or 1 for name, v in self.lengths.items()}

    def search(self, candidate, top_k):
        endpoints = set(tokens(str(candidate['subject']) + ' ' + str(candidate['object'])))
        relation = set(tokens(str(candidate['predicate']) + ' ' + _strings(candidate.get('qualifiers'))))
        quote = set(tokens(' '.join(str(r.get('quote') or '') for r in candidate['evidence'][:3]))) - endpoints
        scores = defaultdict(float)
        for name, query, scale in (('endpoints', endpoints, 1.0), ('endpoints', quote, .25), ('relation', relation, 1.0),
                                   ('sentence', endpoints, 1.0), ('sentence', quote, .5)):
            lengths, mean, index = self.lengths[name], self.mean[name], self.index[name]
            for token in sorted(query):
                postings = index.get(token)
                if not postings:
                    continue
                idf = math.log(1 + (self.count - len(postings) + .5) / (len(postings) + .5)) * self.WEIGHTS[name] * scale
                for i, n in postings:
                    scores[i] += idf * n * 2.2 / (n + 1.2 * (.25 + .75 * lengths[i] / mean))
        if scores:
            bonus = .5 * max(scores.values())
            for doc in {_document(r) for r in candidate['evidence']} - {None}:
                for i in self.documents.get(doc, ()):
                    if i in scores:
                        scores[i] += bonus
        return [i for i, _ in heapq.nsmallest(top_k, scores.items(), key=lambda item: (-item[1], item[0]))]


def _endpoint(value):
    if not isinstance(value, dict):
        return str(value)
    parts = [value.get(k) for k in ('label', 'text', 'mention')]
    if value.get('kind') != 'entity':
        parts.append(value.get('value'))
    parts.extend(value.get('aliases') or [])
    return ' '.join(str(p) for p in parts if p not in (None, ''))


def _strings(value):
    if isinstance(value, dict):
        return ' '.join(_strings(v) for v in value.values())
    if isinstance(value, list):
        return ' '.join(_strings(v) for v in value)
    return value if isinstance(value, str) else ''


def _document(ref):
    value = ref.get('doc_id', ref.get('document_id')) if isinstance(ref, dict) else None
    return None if value is None else str(value)


ADMIN_FIELDS = frozenset({'directory_id', 'normalized_id', 'pending_merge', 'uncertainty_reason'})


def compact(claim):
    """The claim without bookkeeping and repeated text, so that more claims fit into one matching request.

    Everything that can change the meaning stays: endpoints, types, process, predicate, qualifiers,
    participants, the cited sentences and the entity ids (needed for identity issues).
    """
    result = {k: v for k, v in claim.items() if k not in ADMIN_FIELDS and v not in (None, '', [], {})}
    for role in ('subject', 'object'):
        node = claim.get(role)
        if isinstance(node, dict):
            label = node.get('label')
            result[role] = {k: v for k, v in node.items() if k not in ADMIN_FIELDS and v not in (None, '', [], {})
                            and not (k in ('text', 'mention') and v == label)
                            and not (k == 'type' and v in (node.get('types') or []))
                            and not (k == 'value' and v == node.get('id'))}
    refs = [{k: r[k] for k in ('document_id', 'doc_id', 'sentence', 'quote') if r.get(k) not in (None, '')}
            for r in claim.get('source_refs') or [] if isinstance(r, dict)]
    if refs:
        result['source_refs'] = refs
    return result


def split_batches(base, claims, sizes, max_chars):
    """Pack claims into requests of at most BATCH_CLAIMS claims and max_chars characters (exact, linear time)."""
    empty = len(json.dumps(dict(base, claims=[]), ensure_ascii=False))
    batches, batch, used = [], [], empty
    for claim, size in zip(claims, sizes):
        extra = size + (2 if batch else 0)
        if batch and (len(batch) >= BATCH_CLAIMS or used + extra > max_chars):
            batches.append(batch)
            batch, used, extra = [], empty, size
        batch.append(claim)
        used += extra
    batches.append(batch)
    return batches


def audit_ids(candidate_hash, missing_ids, size):
    """Reproducible sample of the candidates that retrieval called missing."""
    ordered = sorted(missing_ids)
    return ordered if len(ordered) <= size else sorted(random.Random(str(candidate_hash)).sample(ordered, size))


def wilson_upper(hits, n, z=1.96):
    if not n:
        return None
    p = hits / n
    center = (p + z * z / (2 * n)) / (1 + z * z / n)
    return round(min(1, center + z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)), 4)
