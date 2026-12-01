import copy
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from quality_control.engine import evaluate
from quality_control.llm import LLMError
from quality_control.matching import Retriever, audit_ids, compact, plan, split_batches, tokens, wilson_upper
from quality_control.models import normalize
from quality_control.prompts import EXTRACT, FIDELITY, MATCH, RUBRIC
from quality_control.server import Service
from quality_control.store import Store

GENES = ['GENE%03d' % i for i in range(60)]


def graph(count=60, documents=3):
    blocks = {d: ' '.join(f'{g} binds TARGET{i}.' for i, g in enumerate(GENES[:count]) if i % documents == d) for d in range(documents)}
    return normalize({'scope': 'All binding facts.', 'claims': [
        {'id': f'c{i}', 'subject': {'id': g, 'text': g, 'type': 'Gene'}, 'predicate': 'BINDS',
         'object': {'id': f'T{i}', 'text': f'TARGET{i}', 'type': 'Gene'}, 'document_id': f'd{i % documents}',
         'source_refs': [{'doc_id': f'd{i % documents}', 'block_id': 'b', 'quote': f'{g} binds TARGET{i}.'}]}
        for i, g in enumerate(GENES[:count])],
        'documents': [{'id': f'd{d}', 'parsing_status': 'complete', 'blocks': [{'id': 'b', 'text': t}]} for d, t in blocks.items()]})


class Model:
    """Answers like a correct reviewer; overrides let a test break single stages."""
    enabled, model, usage = True, 'fixture', {}

    def __init__(self, facts, override=None):
        self.facts, self.override, self.calls, self.seen = facts, override or {}, 0, []

    def count(self, prompt):
        return sum(p.startswith(prompt) for p, _ in self.seen)

    def ask(self, prompt, data):
        self.calls += 1
        self.seen.append((prompt, copy.deepcopy(data)))
        stage = next(s for s in (EXTRACT, FIDELITY, RUBRIC, MATCH) if prompt.startswith(s))
        if stage in self.override:
            value = self.override[stage](prompt, data)
            if value is not None:
                return value
        if stage == EXTRACT:
            b = data['blocks'][0]
            return {'candidates': [{'subject': s, 'predicate': 'binds', 'object': o, 'qualifiers': {}, 'evidence': [
                {'doc_id': b['doc_id'], 'block_id': b['id'], 'quote': f'{s} binds {o}.', 'role': 'supports'}]}
                for s, o in self.facts if f'{s} binds {o}.' in b['text']]}
        if stage == FIDELITY:
            c, b = data['claims'][0], data['blocks'][0]
            ref = dict(c['source_refs'][0], role='supports')
            return {'assessments': [{'claim_id': c['id'], 'verdict': 'SUPPORTED', 'rationale': 'ok', 'evidence': [ref],
                                     'specialization': 90, 'granularity': 90}]}
        if stage == RUBRIC:
            return {}
        c = data['candidates'][0]
        hits = [x['id'] for x in data['claims'] if x['subject']['label'] == c['subject']]
        return {'matches': [{'candidate_id': c['id'], 'status': 'matched' if hits else 'not_found_in_batch',
                             'claim_ids': hits, 'rationale': 'compared'}]}


FACTS = [(g, f'TARGET{i}') for i, g in enumerate(GENES)]
SMALL = {'QC_MATCH_EXHAUSTIVE_LIMIT': '0', 'QC_MATCH_TOP_K': '10', 'QC_MATCH_AUDIT_SAMPLE': '0', 'QC_LLM_MAX_CONCURRENCY': '1'}


class RetrievalTests(unittest.TestCase):
    def test_plan_is_exhaustive_below_the_limit_and_configurable(self):
        self.assertEqual('exhaustive', plan(200)['mode'])
        self.assertEqual(('retrieval', 50, 10), tuple(plan(201)[k] for k in ('mode', 'top_k', 'audit_sample')))
        with patch.dict(os.environ, {'QC_MATCH_TOP_K': 'x', 'QC_MATCH_EXHAUSTIVE_LIMIT': '-5', 'QC_MATCH_AUDIT_SAMPLE': '9999'}):
            self.assertEqual((50, 200), (plan(51)['top_k'], plan(51)['audit_sample']))
            self.assertEqual('exhaustive', plan(50)['mode'])

    def test_tokens_normalise_plural_greek_and_chinese(self):
        self.assertEqual(['cytokine', 'tnf', 'alpha'], tokens('The cytokines TNF-α'))
        self.assertEqual(['肠道', '道菌', '菌群'], tokens('肠道菌群'))

    def test_right_claim_ranks_first_and_other_documents_stay_reachable(self):
        claims = [dict(id=str(i), subject={'label': s}, predicate='BINDS', object={'label': o}, qualifiers={}, document_id=d, source_refs=[])
                  for i, (s, o, d) in enumerate([('Alpha', 'Beta', 'd1'), ('Alpha', 'Gamma', 'd2'), ('Delta', 'Beta', 'd2')])]
        candidate = dict(subject='alpha', predicate='binds', object='gammas', qualifiers={}, evidence=[dict(doc_id='d1', quote='x')])
        self.assertIn(1, Retriever(claims).search(candidate, 3))
        same = dict(candidate, evidence=[dict(doc_id='d2', quote='x')])
        self.assertEqual(1, Retriever(claims).search(same, 3)[0])
        self.assertEqual([], Retriever(claims).search(dict(candidate, subject='zzz', predicate='qqq', object='www'), 3))

    def test_compact_claim_keeps_meaning_and_drops_bookkeeping(self):
        claim = {'id': 'c', 'predicate': 'AFFECTS', 'qualifiers': {'negated': False, 'context': {'dose': 0}}, 'participants': [],
                 'subject': {'id': 'n1', 'value': 'n1', 'label': 'A', 'text': 'A', 'mention': 'alpha', 'type': 'Drug', 'types': ['Drug'],
                             'kind': 'entity', 'directory_id': 'E1', 'pending_merge': False, 'process': {'direction': 'decreased'}},
                 'object': {'kind': 'literal', 'value': 0, 'unit': 'mg'},
                 'source_refs': [{'document_id': 6, 'sentence': 'A does not.', 'title': 'T', 'doi': 'D', 'page': 1}]}
        before = copy.deepcopy(claim)
        small = compact(claim)
        self.assertEqual(before, claim)
        self.assertEqual(claim['qualifiers'], small['qualifiers'])
        self.assertEqual({'id': 'n1', 'label': 'A', 'mention': 'alpha', 'types': ['Drug'], 'kind': 'entity',
                          'process': {'direction': 'decreased'}}, small['subject'])
        self.assertEqual(claim['object'], small['object'])
        self.assertEqual([{'document_id': 6, 'sentence': 'A does not.'}], small['source_refs'])

    def test_batches_respect_both_limits_exactly(self):
        base = dict(scope='s', candidates=[{'id': 'x'}], graph_complete=False, blocks=[])
        claims = [dict(id=str(i), text='y' * (i % 40)) for i in range(130)]
        sizes = [len(json.dumps(c, ensure_ascii=False)) for c in claims]
        batches = split_batches(base, claims, sizes, 2000)
        self.assertEqual(claims, [c for b in batches for c in b])
        for batch in batches:
            self.assertLessEqual(len(batch), 50)
            self.assertLessEqual(len(json.dumps(dict(base, claims=batch), ensure_ascii=False)), 2000)
        self.assertEqual([50, 10], [len(b) for b in split_batches(base, claims[:60], sizes[:60], 10**6)])

    def test_audit_sample_is_reproducible(self):
        ids = [f'c{i}' for i in range(100)]
        self.assertEqual(audit_ids('h', ids, 5), audit_ids('h', reversed(ids), 5))
        self.assertIsNone(wilson_upper(0, 0))
        self.assertLess(0, wilson_upper(0, 10))


@patch.dict(os.environ, SMALL)
class EngineMatchingTests(unittest.TestCase):
    def test_retrieval_sends_one_small_request_per_candidate(self):
        model = Model(FACTS)
        r = evaluate(graph(), model)
        self.assertEqual({'matched': 60}, r['metrics']['candidate_counts'])
        self.assertEqual(60, model.count(MATCH))
        self.assertTrue(all(len(d['claims']) <= 10 and not d['graph_complete'] for p, d in model.seen if p == MATCH))
        self.assertEqual(dict(done=60, total=60, stage='matching'), {k: r['progress'][k] for k in ('done', 'total', 'stage')})

    def test_failed_batch_is_incomplete_not_ambiguous(self):
        def broken(prompt, data):
            if data['candidates'][0]['subject'] == 'GENE007':
                raise LLMError('LLM_TRUNCATED_RESPONSE')
        r = evaluate(graph(), Model(FACTS, {MATCH: broken}))
        self.assertEqual({'matched': 59, 'incomplete': 1}, r['metrics']['candidate_counts'])
        self.assertEqual('incomplete', r['stages']['matching'])

    def test_audit_detects_claims_that_retrieval_missed(self):
        with patch.dict(os.environ, {'QC_MATCH_AUDIT_SAMPLE': '3'}), patch('quality_control.engine.Retriever.search', lambda self, c, k: [0]):
            r = evaluate(graph(), Model(FACTS))
        self.assertEqual({'matched': 1, 'missing': 59}, r['metrics']['candidate_counts'])
        audit = r['dimension_details']['completeness']['match_audit']
        self.assertEqual((3, 3, 1.0), (audit['audited'], audit['matched_elsewhere'], audit['missed_rate']))

    def test_deterministic_failures_get_one_targeted_retry(self):
        for code in ('LLM_INVALID_EVIDENCE_ID', 'LLM_TRUNCATED_RESPONSE'):
            def once(prompt, data, code=code):
                if data['claims'][0]['id'] == 'c3' and prompt == FIDELITY:
                    raise LLMError(code)
            r = evaluate(graph(), Model(FACTS, {FIDELITY: once}))
            self.assertEqual((60, [], 1), (len(r['assessments']), r['errors'], r['llm_targeted_retries']))

            def always(prompt, data, code=code):
                if data['claims'][0]['id'] == 'c3':
                    raise LLMError(code)
            model = Model(FACTS, {FIDELITY: always})
            r = evaluate(graph(), model)
            self.assertEqual(59, len(r['assessments']))
            self.assertEqual([code], [e['code'] for e in r['errors']])
            self.assertEqual(61, model.count(FIDELITY))


@patch.dict(os.environ, SMALL)
class ResumeTests(unittest.TestCase):
    def interrupted(self, after, model=None):
        model = model or Model(FACTS)
        report = evaluate(graph(), model, stop_reason=lambda: 'RUN_CANCELLED' if model.calls >= after else None)
        self.assertEqual('RUN_CANCELLED', report['failure_code'])
        return json.loads(json.dumps(report))

    def test_resume_redoes_only_what_is_missing(self):
        prior = self.interrupted(3 + 60 + 25)
        done = len(prior['matches'])
        self.assertTrue(0 < done < 60)
        model = Model(FACTS)
        r = evaluate(graph(), model, prior=prior)
        self.assertEqual((0, 0, 60 - done), (model.count(EXTRACT), model.count(FIDELITY), model.count(MATCH)))
        self.assertEqual(dict(candidates=60, assessments=60, matches=done), r['reused'])
        whole = evaluate(graph(), Model(FACTS))
        for key in ('dimensions', 'stages', 'gate', 'candidate_hash', 'metrics'):
            self.assertEqual(whole[key], r[key])

    def test_matches_of_another_procedure_are_not_reused(self):
        prior = self.interrupted(3 + 60 + 25)
        del prior['matching']
        model = Model(FACTS)
        r = evaluate(graph(), model, prior=prior)
        self.assertEqual((0, 60), (model.count(EXTRACT), model.count(MATCH)))
        self.assertEqual(0, r['reused']['matches'])

    def test_failed_claims_are_reviewed_again(self):
        bad = Model(FACTS, {FIDELITY: lambda p, d: {'assessments': []} if d['claims'][0]['id'] in ('c1', 'c2') else None})
        prior = self.interrupted(3 + 60 + 25, bad)
        model = Model(FACTS)
        r = evaluate(graph(), model, prior=prior)
        self.assertEqual(2, model.count(FIDELITY))
        self.assertEqual({'SUPPORTED': 60}, r['metrics']['labels'])

    def test_unfinished_extraction_or_other_input_starts_over(self):
        good = self.interrupted(3 + 60 + 25)
        tampered = copy.deepcopy(good)
        tampered['candidates'][0]['subject'] = 'changed'
        for prior in (self.interrupted(2), tampered, dict(good, model='other'), dict(good, snapshot_hash='x'), {}, None):
            model = Model(FACTS)
            r = evaluate(graph(), model, prior=prior)
            self.assertEqual(3, model.count(EXTRACT))
            self.assertNotIn('reused', r)


class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / 'qc.sqlite3')
        self.models = []
        self.service = Service(self.store, self.factory)
        self.service.gold_dir = Path(self.tmp.name) / 'none'
        self.addCleanup(self.service.pool.shutdown)
        self.gid = self.store.add_graph(graph(), {})

    def factory(self):
        self.models.append(Model(FACTS))
        return self.models[-1]

    def run_to_end(self, **options):
        rid = self.service.submit(self.gid, 'llm', **options)['id']
        for _ in range(400):
            run = self.store.run(rid)
            if run['status'] not in ('queued', 'running'):
                return run
            time.sleep(.05)
        self.fail('review did not finish')

    def unfinished(self, status):
        rid = self.store.start_run(self.gid, 'llm')
        model = Model(FACTS)
        with patch.dict(os.environ, SMALL):
            report = evaluate(graph(), model, stop_reason=lambda: 'RUN_CANCELLED' if model.calls >= 88 else None)
        self.store.update_run(rid, status, report, error='X')
        return rid

    @patch.dict(os.environ, SMALL)
    def test_next_review_continues_an_unfinished_one(self):
        for status in ('interrupted', 'cancelled', 'failed'):
            prior = self.unfinished(status)
            run = self.run_to_end()
            self.assertEqual('completed', run['status'])
            self.assertEqual(prior, run['report']['resumed_from'])
            self.assertEqual(0, self.models[-1].count(EXTRACT))

    @patch.dict(os.environ, SMALL)
    def test_fresh_or_after_completion_starts_over(self):
        self.unfinished('cancelled')
        self.assertNotIn('reused', self.run_to_end(fresh=True)['report'])
        self.assertNotIn('reused', self.run_to_end()['report'])

    def test_progress_is_published_without_rewriting_the_report(self):
        rid = self.store.start_run(self.gid, 'llm')
        self.store.update_run(rid, 'running', {'progress': {'requests': 1}, 'assessments': []})
        before = self.store.run(rid)
        self.store.update_progress(rid, {'progress': {'requests': 9, 'stage': 'matching', 'done': 2, 'total': 4}})
        self.assertEqual(before, self.store.run(rid))
        shown = self.store.list_graph_overviews()[0]['latest_run']['report']['progress']
        self.assertEqual((9, 2, 4), (shown['requests'], shown['done'], shown['total']))


if __name__ == '__main__':
    unittest.main()
