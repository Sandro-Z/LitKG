"""Reuse the finished stages of an interrupted, cancelled or failed review of the same snapshot.

Only results produced from identical input by the same prompts and model are reused; everything else is redone.
"""
from .models import digest

IDENTITY = ('version', 'prompt_version', 'snapshot_hash', 'corpus_hash', 'policy_hash', 'model')
EXTRACTED = ('candidates', 'noun_phrases', 'predicate_mentions', 'negations', 'document_coverage')


def reusable(report, prior):
    """True if prior's frozen candidates may replace a new extraction.

    A cancelled extraction also gets a candidate hash, so completion needs its own proof: the marker, or
    (reports of older versions) any verdict, because the claim stage only starts after a full extraction.
    """
    return (isinstance(prior, dict) and all(prior.get(k) == report.get(k) and report.get(k) for k in IDENTITY)
            and all(isinstance(prior.get(k), list) for k in EXTRACTED + ('assessments', 'matches', 'errors'))
            and bool(prior.get('extraction_done') or prior['assessments'] or prior['matches'])
            and prior.get('candidate_hash') == digest(prior['candidates']))


def restore(report, prior, claim_ids):
    """Copy finished work into report.  Failed claims and unfinished candidates are left for another attempt."""
    for key in EXTRACTED:
        report[key] = list(prior[key])
    report['extraction_done'] = True
    if prior.get('llm_truncation_retries'):
        report['llm_truncation_retries'] = prior['llm_truncation_retries']
    failed = {e.get('claim_id') for e in prior['errors'] if e.get('code') == 'INVALID_ASSESSMENT'}
    claims = {a['claim_id'] for a in prior['assessments'] if a['claim_id'] in claim_ids and a['claim_id'] not in failed}
    report['assessments'] = [a for a in prior['assessments'] if a['claim_id'] in claims]
    report['dimension_assessments'] = [d for d in prior.get('dimension_assessments', []) if d['claim_id'] in claims]
    report['limitations'] += [x for x in prior.get('limitations', [])
                              if x.startswith('声明 ') and x.split(' ', 2)[1] in claims]
    matched = set()
    # Verdicts of another matching procedure are not comparable and are never mixed in.
    if prior.get('matching') == report['matching']:
        report['matches'] = [m for m in prior['matches'] if m['status'] != 'incomplete']
        matched = {m['candidate_id'] for m in report['matches']}
        report['identity_issues'] = list(prior.get('identity_issues', []))
        if isinstance(prior.get('match_audit'), list):
            report['match_audit'] = list(prior['match_audit'])
    report['errors'] = [e for e in prior['errors'] if e['stage'] == 'extraction'
                        or e['stage'] in ('fidelity', 'rubric') and e.get('claim_id') in claims
                        or e['stage'] == 'matching' and e.get('candidate_id') in matched]
    report['reused'] = dict(candidates=len(report['candidates']), assessments=len(claims), matches=len(matched))
