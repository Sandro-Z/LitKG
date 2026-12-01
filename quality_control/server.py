"""Dependency-free single-user HTTP service and static review frontend."""
import json
import logging
import sqlite3
import time
import os
import re
import threading
import http.client
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from .engine import evaluate
from .adaptive import configured_max_concurrency
from .gold import GOLD_EVAL_VERSION, list_profiles, review_all
from .llm import Client, NoRedirect
from .models import normalize, blocks, anchor, digest, public_claim, SCENARIOS, VERSION
from .sources import attach_litkg_sources, attach_uploaded_sources
from .store import ActiveGraphRunError, Store

STATIC = Path(__file__).parent / 'static'
MAX_BODY = 64 * 1024 * 1024
MAX_LITKG_EXPORT = 128 * 1024 * 1024
MAX_GOLD_FILE = 256 * 1024 * 1024
GOLD_FILE = re.compile(r'gold\.([a-z0-9]+)-([a-z0-9]+)\.json')


class Service:
    def __init__(self, store, client_factory=Client):
        self.store, self.client_factory = store, client_factory
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.litkg_base = os.environ.get('QC_LITKG_URL', 'http://host.docker.internal:8080').rstrip('/')
        # Gold files produced on the server by benchmarks/prepare.py (mounted read-only in Docker).
        self.gold_dir = Path(os.environ.get('QC_GOLD_DIR', str(Path(__file__).resolve().parents[1] / 'data' / 'benchmarks')))
        self.gold_file_cache = {}   # (file, size, mtime_ns) -> gold_set_id, so unchanged files are read once
        self.store.recover()

    def gold_files(self):
        """gold.<bench>-<split>.json files available on the server (no content is read here)."""
        result = []
        if self.gold_dir.is_dir():
            for path in sorted(self.gold_dir.iterdir()):
                match = GOLD_FILE.fullmatch(path.name)
                if match and path.is_file() and not path.is_symlink():
                    stat = path.stat()
                    result.append(dict(file=path.name, kind='dimbre' if match.group(1) == 'dimbre' else 'biored',
                                       benchmark=match.group(1), split=match.group(2), bytes=stat.st_size,
                                       modified=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(stat.st_mtime))))
        return result

    def read_gold_file(self, name):
        if not isinstance(name, str) or not GOLD_FILE.fullmatch(name):
            raise ValueError('GOLD_FILE_INVALID')
        path = self.gold_dir / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('GOLD_FILE_NOT_FOUND')
        if path.stat().st_size > MAX_GOLD_FILE:
            raise ValueError('GOLD_FILE_TOO_LARGE')
        try:
            return json.loads(path.read_text(encoding='utf-8'))
        except (ValueError, UnicodeError):
            raise ValueError('GOLD_PAYLOAD_INVALID') from None

    def local_get(self, path, *, max_bytes=MAX_BODY):
        if not re.fullmatch(r'/knowledge-bases(?:\?limit=500|/[1-9][0-9]*/quality-export)', path):
            raise ValueError('无效 LitKG 导入路径')
        request = urllib.request.Request(self.litkg_base + path, headers={"Accept": "application/json"})
        try:
            with urllib.request.build_opener(NoRedirect).open(request, timeout=120) as response:
                length = response.headers.get("Content-Length", "")
                if length.isdecimal() and int(length) > max_bytes:
                    raise ValueError("LITKG_EXPORT_TOO_LARGE")
                raw = response.read(max_bytes + 1)
        except urllib.error.HTTPError as exc:
            raise ValueError(f"LITKG_UPSTREAM_HTTP_{exc.code}") from None
        except urllib.error.URLError as exc:
            code = "LITKG_UPSTREAM_TIMEOUT" if isinstance(exc.reason, TimeoutError) else "LITKG_UPSTREAM_UNREACHABLE"
            raise ValueError(code) from None
        except TimeoutError:
            raise ValueError("LITKG_UPSTREAM_TIMEOUT") from None
        except (OSError, http.client.HTTPException):
            raise ValueError("LITKG_UPSTREAM_UNREACHABLE") from None
        if len(raw) > max_bytes:
            raise ValueError("LITKG_EXPORT_TOO_LARGE")
        try:
            return json.loads(raw)
        except (ValueError, UnicodeError):
            raise ValueError("LITKG_UPSTREAM_INVALID_JSON") from None

    def sync_gold_files(self):
        """Import every gold.<bench>-<split>.json in the server's gold directory (deduplicated by content hash).

        Returns a list of {file, code} for files that could not be imported; they are reported, never fatal.
        """
        problems = []
        for item in self.gold_files():
            path = self.gold_dir / item['file']
            try:
                stat = path.stat()
                key = (item['file'], stat.st_size, stat.st_mtime_ns)
                if key in self.gold_file_cache:
                    continue
                payload = self.read_gold_file(item['file'])
                kind = payload.get('kind') if isinstance(payload, dict) else None
                self.gold_file_cache[key] = self.store.add_gold_set(kind, None, payload)['id']
            except (OSError, ValueError) as exc:
                problems.append(dict(file=item['file'], code=str(exc) if isinstance(exc, ValueError) else 'GOLD_FILE_UNREADABLE'))
        return problems

    def gold_review(self, gid, graph, report, rid, trigger):
        """Gold-standard part of a review: all gold sets, all modes; full results go to gold_evals."""
        try:
            problems = self.sync_gold_files()
            qc_report, qc_run_id = report, rid
            if not report.get('assessments'):
                # A local rerun calibrates against the latest completed LLM review, if any.
                qc_run_id, qc_report = self.store.latest_llm_report(gid)
            summary, evaluations = review_all(graph, self.store.gold_sets_for_review(), qc_report=qc_report,
                                              qc_run_id=qc_run_id, trigger=trigger)
            for entry, (gold_set_id, gold_report, errors) in zip(summary['sets'], evaluations):
                gold_report['review_run_id'] = rid
                entry['gold_eval_id'] = self.store.add_gold_eval(gid, gold_set_id, gold_report, errors)
            summary['file_problems'] = problems
            summary['calibration_run_id'] = qc_run_id
            return summary
        except Exception:
            # Gold data and graph content never go into logs; the review itself goes on.
            logging.getLogger(__name__).warning('gold-standard review failed')
            return dict(version=GOLD_EVAL_VERSION, status='failed', code='GOLD_REVIEW_FAILED')

    def submit(self, gid, mode, fresh=False):
        if mode not in {'automatic', 'llm'}:
            raise ValueError('mode 必须为 automatic 或 llm')
        if mode == 'llm' and not self.client_factory().enabled:
            raise ValueError('LLM_NOT_CONFIGURED')
        rid = self.store.start_run(gid, mode)
        def work():
            try:
                if self.store.run_cancel_requested(rid):
                    self.store.update_run(rid, 'cancelled', error='RUN_CANCELLED')
                    return
                self.store.update_run(rid, 'running')
                graph = self.store.graph(gid)
                client = self.client_factory() if mode == 'llm' else None
                last_checkpoint = last_progress = time.monotonic() - 5
                checkpoint_interval = 5.0
                prior_id, prior = (None, None) if fresh or client is None else self.store.unfinished_llm_report(gid, rid)

                def stop_reason():
                    if self.store.run_cancel_requested(rid):
                        return 'RUN_CANCELLED'
                    return None

                if client is not None:
                    client.cancel_check = stop_reason

                def checkpoint(report):
                    nonlocal last_checkpoint, last_progress, checkpoint_interval
                    now = time.monotonic()
                    if now - last_checkpoint >= checkpoint_interval:
                        if report.get('reused'):
                            report['resumed_from'] = prior_id
                        self.store.update_run(rid, 'running', report)
                        last_checkpoint = last_progress = time.monotonic()
                        # A large report takes seconds to write: spend at most 1/20 of the time on it.
                        checkpoint_interval = max(5.0, 20 * (last_checkpoint - now))
                    elif now - last_progress >= 5:
                        self.store.update_progress(rid, report)
                        last_progress = now

                trigger = 'llm_review' if mode == 'llm' else 'local_review'
                result = evaluate(graph, client, checkpoint, max_chars=int(os.environ.get('QC_CONTEXT_CHARS', '48000')),
                                  stop_reason=stop_reason, prior=prior,
                                  gold_review=lambda report: self.gold_review(gid, graph, report, rid, trigger))
                if result.get('reused'):
                    result['resumed_from'] = prior_id
                failure = result.get('failure_code')
                self.store.update_run(rid, 'failed' if failure else 'completed', result, error=failure)
            except Exception:
                # Provider errors, imported data and local configuration never go into logs.
                self.store.update_run(rid, 'failed', error='REVIEW_FAILED')
        self.pool.submit(work)
        return self.store.run(rid)


def handler(service):
    class Handler(BaseHTTPRequestHandler):
        server_version = 'LitKG-QC/1'
        def log_message(self, *args):
            pass

        def reply(self, value, code=200, content_type='application/json; charset=utf-8'):
            data = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
            self.send_response(code)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            try:
                self.dispatch('GET')
            except KeyError:
                self.reply({'error': 'NOT_FOUND'}, 404)
            except ValueError as exc:
                self.reply({'error': str(exc)}, 400)
            except Exception:
                self.reply({'error': 'INTERNAL_ERROR'}, 500)

        def do_POST(self):
            try:
                # Same-origin browser mutations, and ordinary local API clients.
                origin = self.headers.get('Origin')
                if origin and urllib.parse.urlsplit(origin).netloc != self.headers.get('Host'):
                    self.reply({'error': 'ORIGIN_REJECTED'}, 403)
                    return
                if self.headers.get('Content-Type', '').split(';')[0] != 'application/json':
                    self.reply({'error': 'JSON_REQUIRED'}, 415)
                    return
                self.dispatch('POST')
            except KeyError:
                self.reply({'error': 'NOT_FOUND'}, 404)
            except ValueError as exc:
                self.reply({'error': str(exc)}, 400)
            except Exception:
                self.reply({'error': 'INTERNAL_ERROR'}, 500)

        def body(self):
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= MAX_BODY:
                raise ValueError('请求大小须为1字节至64MiB')
            self.connection.settimeout(30)
            raw = self.rfile.read(size)
            try:
                value = json.loads(raw, parse_constant=lambda x: (_ for _ in ()).throw(ValueError('非有限数值')))
            except (ValueError, UnicodeError):
                raise ValueError('INVALID_JSON') from None
            if not isinstance(value, dict):
                raise ValueError('请求须为JSON对象')
            return value

        def dispatch(self, method):
            parts = urllib.parse.urlsplit(self.path)
            path = parts.path
            if method == 'GET' and path == '/health':
                self.reply({'status': 'ok', 'version': VERSION})
            elif method == 'GET' and path == '/api/config':
                client = service.client_factory()
                self.reply(dict(version=VERSION, llm_configured=client.enabled, model=client.model,
                                llm_max_concurrency=configured_max_concurrency(), gold_version=GOLD_EVAL_VERSION,
                                gold_files=len(service.gold_files()), gold_sets=len(service.store.list_gold_sets()),
                                gold_directory_configured=service.gold_dir.is_dir(),
                                scenarios={k: {'name': v[0], 'levels': v[1]} for k, v in SCENARIOS.items()}))
            elif method == 'GET' and path == '/api/litkg/knowledge-bases':
                self.reply(service.local_get('/knowledge-bases?limit=500'))
            elif method == 'POST' and path == '/api/import/litkg':
                body = self.body()
                kid = body.get('knowledge_base_id')
                if not isinstance(kid, int) or isinstance(kid, bool) or kid < 1:
                    raise ValueError('knowledge_base_id须为正整数')
                raw = service.local_get(f'/knowledge-bases/{kid}/quality-export', max_bytes=MAX_LITKG_EXPORT)
                if body.get('scope'):
                    raw.setdefault('policy', {})['scope'] = body['scope']
                graph = normalize(raw, body.get('name', ''))
                source_dir = os.environ.get("QC_LITKG_SOURCE_DIR", str(Path(__file__).resolve().parents[1] / "data" / "uploads"))
                sources = attach_litkg_sources(graph, source_dir)
                self.reply({"id": service.store.add_graph(graph, raw), "original_sources": sources}, 201)
            elif method == 'POST' and path == '/api/graphs':
                body = self.body()
                payload = body.get('payload')
                if isinstance(payload, list):
                    payload = {'claims': payload}
                if not isinstance(payload, dict):
                    raise ValueError('payload须为JSON图谱对象或claim数组')
                for field in ('documents', 'ontology', 'scope'):
                    if field in body:
                        if field == 'documents':
                            payload.setdefault('documents', []).extend(body[field])
                        else:
                            payload.setdefault('policy', {})[field] = body[field]
                graph = normalize(payload, body.get('name', ''), body.get('mapping'))
                sources = attach_uploaded_sources(graph, body.get("source_files", []), body.get("source_complete"))
                self.reply({"id": service.store.add_graph(graph, payload), "original_sources": sources}, 201)
            elif method == 'GET' and path == '/api/graphs':
                if urllib.parse.parse_qs(parts.query).get('view') == ['overview']:
                    self.reply({'graphs': service.store.list_graph_overviews()})
                    return
                self.reply({'graphs': service.store.list_graphs()})
            elif method == 'GET' and path == '/api/gold-profiles':
                self.reply({'profiles': list_profiles(), 'version': GOLD_EVAL_VERSION})
            elif method == 'GET' and path == '/api/gold-files':
                self.reply({'files': service.gold_files(), 'directory_configured': service.gold_dir.is_dir()})
            elif method == 'POST' and path == '/api/gold-sets':
                body = self.body()
                payload = body.get('payload')
                if body.get('server_file') is not None:
                    # Import a file that already exists on the server; nothing is uploaded.
                    payload = service.read_gold_file(body['server_file'])
                kind = body.get('kind') or (payload.get('kind') if isinstance(payload, dict) else None)
                result = service.store.add_gold_set(kind, body.get('name'), payload)
                self.reply(result, 201 if result['created'] else 200)
            elif method == 'GET' and path == '/api/gold-sets':
                self.reply({'gold_sets': service.store.list_gold_sets()})
            elif method == 'GET' and path == '/api/gold-evals':
                gold_set_id = urllib.parse.parse_qs(parts.query).get('gold_set_id', [None])[0]
                self.reply({'evals': service.store.list_gold_evals(gold_set_id=gold_set_id)})
            elif method == 'GET' and re.fullmatch(r'/api/gold-evals/[0-9a-f]{32}(?:/errors)?', path):
                pieces = path.strip('/').split('/')
                self.reply(service.store.gold_eval(pieces[2], errors=len(pieces) == 4))
            elif method == 'POST' and re.fullmatch(r'/api/runs/[^/]+/cancel', path):
                self.body()
                run_id = path.split('/')[3]
                if service.store.request_run_cancel(run_id):
                    self.reply({'cancel_requested': True}, 202)
                else:
                    self.reply({'error': 'RUN_NOT_ACTIVE'}, 409)
            elif method == 'GET' and path.startswith('/api/runs/'):
                self.reply(service.store.run(path.split('/')[-1]))
            elif path.startswith('/api/graphs/'):
                pieces = path.strip('/').split('/')
                gid = pieces[2]
                action = pieces[3] if len(pieces) > 3 else ''
                if method == 'POST' and action == 'delete' and len(pieces) == 4:
                    if self.body().get('confirm_graph_id') != gid:
                        raise ValueError('GRAPH_DELETE_CONFIRMATION_REQUIRED')
                    try:
                        service.store.delete_graph(gid)
                    except ActiveGraphRunError:
                        self.reply({'error': 'GRAPH_REVIEW_ACTIVE'}, 409)
                    except sqlite3.Error as exc:
                        code = getattr(exc, 'sqlite_errorcode', 0) & 255
                        logging.getLogger(__name__).warning('graph delete failed (sqlite code %d)', code)
                        if code == sqlite3.SQLITE_FULL:
                            self.reply({'error': 'GRAPH_DELETE_DISK_FULL'}, 507)
                        elif code in (sqlite3.SQLITE_READONLY, sqlite3.SQLITE_PERM, sqlite3.SQLITE_AUTH):
                            self.reply({'error': 'GRAPH_DELETE_DATABASE_READ_ONLY'}, 500)
                        elif code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                            self.reply({'error': 'GRAPH_DELETE_BUSY'}, 503)
                        elif code == sqlite3.SQLITE_CONSTRAINT:
                            self.reply({'error': 'GRAPH_DELETE_CONFLICT'}, 409)
                        else:
                            self.reply({'error': 'GRAPH_DELETE_STORAGE_ERROR'}, 500)
                    else:
                        self.reply({'deleted': gid})
                    return
                if method == 'GET' and action == 'report':
                    offset = urllib.parse.parse_qs(parts.query).get('offset', ['0'])[0]
                    if not re.fullmatch(r'[0-9]{1,8}', offset):
                        raise ValueError('INVALID_REPORT_OFFSET')
                    self.reply({'run': service.store.latest_run_page(gid, int(offset))})
                    return
                if method == 'GET' and not action:
                    graph = service.store.graph(gid)
                    self.reply(dict(id=gid, graph=graph, latest_run=service.store.latest_run(gid)))
                elif method == 'GET' and action == 'export':
                    graph = service.store.graph(gid)
                    self.reply(dict(graph=graph, run=service.store.latest_run(gid), human=service.store.sample_state(gid)))
                elif method == 'GET' and action == 'gold-evals' and len(pieces) == 4:
                    self.reply({'evals': service.store.list_gold_evals(graph_id=gid)})
                elif method == 'POST' and action == 'runs':
                    body = self.body()
                    fresh = body.get('fresh', False)
                    if not isinstance(fresh, bool):
                        raise ValueError('fresh须为布尔值')
                    self.reply(service.submit(gid, body.get('mode', 'automatic'), fresh), 202)
                elif method == 'POST' and action == 'sample':
                    body = self.body()
                    self.reply(service.store.sample(gid, body.get('adaptive', True), body.get('new_round', False), body.get('name', '')))
                elif method == 'GET' and action == 'sample':
                    self.reply(service.store.sample_state(gid, urllib.parse.parse_qs(parts.query).get('round_id', [None])[0]))
                elif method == 'GET' and action == 'rounds':
                    self.reply(service.store.sample_state(gid))
                elif method == 'POST' and action == 'rounds':
                    body = self.body()
                    self.reply(service.store.sample(gid, body.get('adaptive', True), True, body.get('name', '')), 201)
                elif method == 'POST' and action == 'reviews':
                    body = self.body()
                    self.reply(service.store.review(gid, body.get('claim_id'), body.get('reviewer'), body.get('verdict'), body.get('note', ''), body.get('round_id')))
                elif method == 'GET' and action == 'claims' and len(pieces) == 5:
                    cid = urllib.parse.unquote(pieces[4])
                    claim, graph, extra = service.store.claim_context(gid, cid)
                    corpus = blocks(graph)
                    evidence = []
                    for ref in claim['source_refs'] + extra:
                        a = anchor(ref, corpus)
                        doc = str(ref.get('doc_id', ref.get('document_id')))
                        bid = str(ref.get('block_id', ref.get('chunk_id')))
                        block = corpus.get((doc, bid))
                        evidence.append(dict(reference=ref, anchor=a, block=block, verified=bool(a),
                                             warning=None if a else '引用尚未锚定；证据句本身不证明已读原文'))
                    # Fallback exposes saved source blocks even if references are absent.
                    if not evidence:
                        evidence = [dict(reference={}, anchor=None, block=b, verified=False, warning='无已验证锚点')
                                    for (doc, _), b in corpus.items() if claim.get('document_id') == doc]
                    self.reply(dict(claim=public_claim(claim, {n['id']: n for n in graph['nodes']}), evidence=evidence))
                else:
                    raise KeyError()
            elif method == 'GET' and path in {'/', '/app.js', '/style.css'}:
                filename = {'/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css'}[path]
                mime = {'/': 'text/html', '/app.js': 'text/javascript', '/style.css': 'text/css'}[path]
                self.reply((STATIC / filename).read_bytes(), content_type=mime + '; charset=utf-8')
            else:
                raise KeyError()
    return Handler


def configure_sqlite_temp(db_path):
    """Keep SQLite spill files off the container's small temporary filesystem."""
    configured = os.environ.get('SQLITE_TMPDIR')
    if configured:
        temp_dir = Path(configured)
    else:
        temp_dir = Path(db_path).resolve().parent / '.sqlite-tmp'
        temp_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if temp_dir.is_symlink() or not temp_dir.is_dir() or not os.access(temp_dir, os.W_OK | os.X_OK):
        raise RuntimeError('SQLITE_TEMP_DIRECTORY_UNWRITABLE')
    os.environ['SQLITE_TMPDIR'] = str(temp_dir)


def main():
    os.umask(0o077)
    db_path = os.environ.get('QC_DB_PATH', '/data/quality.sqlite3')
    configure_sqlite_temp(db_path)
    store = Store(db_path)
    service = Service(store)
    server = ThreadingHTTPServer((os.environ.get('QC_BIND', '127.0.0.1'), int(os.environ.get('QC_PORT', '8090'))), handler(service))
    server.serve_forever()


if __name__ == '__main__':
    main()
