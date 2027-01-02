"""public/sc.py against a local mock hub. Run with: npm run test:py"""
import contextlib
import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("sc", Path(__file__).parent.parent / "public" / "sc.py")
sc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sc)

TOKEN = "sc_test"


class Hub(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def answer(self):
        url = urlsplit(self.path)
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        is_json = self.headers.get("Content-Type") == "application/json"
        call = {"method": self.command, "path": url.path, "query": parse_qs(url.query), "headers": dict(self.headers),
                "body": json.loads(raw) if is_json and raw else raw}
        self.server.calls.append(call)
        status, value, *extra = self.server.reply(call)
        data = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.send_response(status)
        for name, text in (extra[0] if extra else {}).items():
            self.send_header(name, text)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PUT = answer


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Hub)
        self.server.calls = []
        self.server.reply = lambda call: (200, {"ok": True})
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.client = sc.SharedContextClient(token=TOKEN, base_url=self.url + "/mcp", agent_label="nightly")

    def last(self):
        return self.server.calls[-1]

    def test_each_method_sends_one_plain_bearer_request(self):
        c = self.client
        cases = [
            (lambda: c.discover("acme/notes", detail="full", tables=["a", "b"], include_archived=True), "GET", "/api/discover",
             {"circle": ["acme/notes"], "detail": ["full"], "tables": ["a", "b"], "include_archived": ["true"]}, b""),
            (lambda: c.head("notes", since_head=4, wait_seconds=5), "GET", "/api/circles/notes/head",
             {"since_head": ["4"], "wait_seconds": ["5"]}, b""),
            (lambda: c.query("acme/notes", "SELECT $1", ["x"]), "POST", "/api/circles/acme%2Fnotes/query", {},
             {"sql": "SELECT $1", "params": ["x"]}),
            (lambda: c.queries("notes", [{"name": "one", "sql": "SELECT 1"}]), "POST", "/api/circles/notes/queries", {},
             {"queries": [{"name": "one", "sql": "SELECT 1"}]}),
            (lambda: c.changes("notes", 7, tables=["a"]), "GET", "/api/circles/notes/changes",
             {"since_head": ["7"], "tables": ["a"]}, b""),
            (lambda: c.export("notes"), "GET", "/api/circles/notes/export", {}, b""),
            (lambda: c.files_list("notes", status="all", limit=5), "GET", "/api/circles/notes/files",
             {"status": ["all"], "limit": ["5"]}, b""),
        ]
        for call, method, path, query, body in cases:
            with self.subTest(path):
                self.assertEqual(call(), {"ok": True})
                seen = self.last()
                self.assertEqual((seen["method"], seen["path"], seen["query"], seen["body"]), (method, path, query, body))
                self.assertEqual(seen["headers"]["Authorization"], "Bearer " + TOKEN)
                self.assertEqual(seen["headers"]["X-Agent-Label"], "nightly")
                self.assertNotIn("urllib", seen["headers"]["User-Agent"])
        self.assertEqual(len(self.server.calls), len(cases))

    def test_commit_distinguishes_an_omitted_head_from_empty_history(self):
        self.client.commit("notes", "Claim", "UPDATE t SET a=$1", [1], idempotency_key="k", dry_run=True)
        self.assertEqual(self.last()["body"], {
            "message": "Claim", "sql": "UPDATE t SET a=$1", "params": [1], "idempotency_key": "k", "dry_run": True})
        self.client.commit("notes", "First", statements=[{"sql": "SELECT 1"}], expected_head=None)
        self.assertEqual(self.last()["body"], {"message": "First", "statements": [{"sql": "SELECT 1"}], "expected_head": None})

    def test_query_all_pages_by_key_after_the_callers_params(self):
        pages = [{"head": 3, "rows": [{"id": 1}, {"id": 2}], "truncated": True}, {"head": 4, "rows": [{"id": 3}], "truncated": False}]
        self.server.reply = lambda call: (200, pages[len(self.server.calls) - 1])
        result = self.client.query_all("notes", "SELECT id FROM t WHERE kind = $1;", "id", ["a"])
        self.assertEqual(result, {"rows": [{"id": 1}, {"id": 2}, {"id": 3}], "head": 4, "head_changed": True})
        first, second = (call["body"] for call in self.server.calls)
        self.assertEqual(first["params"], ["a"])
        self.assertNotIn(";", first["sql"])
        self.assertEqual(second["params"], ["a", 2])
        self.assertIn('WHERE "id" > $2 ORDER BY "id"', second["sql"])

        self.server.reply = lambda call: (200, {"head": 3, "rows": [{"id": None}], "truncated": False})
        with self.assertRaisesRegex(sc.SharedContextError, "unique"):
            self.client.query_all("notes", "SELECT id FROM t", "id")
        with self.assertRaises(ValueError):
            self.client.query_all("notes", "SELECT id FROM t", 'id" --')

    def test_upload_and_download_keep_the_token_away_from_storage(self):
        content = b"a,b\n1,2\n"

        def reply(call):
            if call["path"] == "/put":
                return 200, b""
            if call["path"] == "/get":
                return 200, content
            if call["body"]["action"] == "request_upload":
                return 200, {"file_id": "f1", "version": 2, "upload_url": self.url + "/put?sig=s", "headers": {"Content-Type": "text/csv"}}
            if call["body"]["action"] == "get_download_url":
                return 200, {"download_url": self.url + "/get?sig=s"}
            return 200, {"file_id": "f1", "status": "ready"}

        self.server.reply = reply
        with tempfile.TemporaryDirectory() as folder:
            source, target = Path(folder, "data.csv"), Path(folder, "copy.csv")
            source.write_bytes(content)
            done = self.client.upload_file("notes", source, file_id="f1", mime_type="text/csv", register={"title": "Data"})
            self.assertEqual(done["status"], "ready")
            request, put, finalize = self.server.calls
            self.assertEqual(request["body"], {"action": "request_upload", "filename": "data.csv", "size_bytes": len(content),
                                               "file_id": "f1", "mime_type": "text/csv"})
            self.assertEqual((put["method"], put["body"], put["headers"]["Content-Type"]), ("PUT", content, "text/csv"))
            self.assertNotIn("Authorization", put["headers"])
            self.assertEqual(finalize["body"], {"action": "finalize_upload", "file_id": "f1", "version": 2,
                                                "register": {"title": "Data"}, "sha256": hashlib.sha256(content).hexdigest()})
            self.assertEqual(self.client.download_file("notes", "f1", target, version=1), content)
            self.assertEqual(target.read_bytes(), content)
            self.assertEqual(self.server.calls[-2]["body"], {"action": "get_download_url", "file_id": "f1", "version": 1})
            self.assertNotIn("Authorization", self.last()["headers"])

    def test_errors_carry_status_code_and_body_and_never_follow_redirects(self):
        self.server.reply = lambda call: (409, {"error": "Head moved", "code": "head_conflict"})
        with self.assertRaises(sc.SharedContextError) as caught:
            self.client.commit("notes", "m", "DELETE FROM t", expected_head=1)
        self.assertEqual((caught.exception.status, caught.exception.code), (409, "head_conflict"))
        self.assertIn("Head moved", str(caught.exception))

        self.server.reply = lambda call: (429, {"error": "Slow down", "code": "rate_limited"}, {"Retry-After": "3"})
        with self.assertRaises(sc.SharedContextError) as caught:
            self.client.discover()
        self.assertEqual(caught.exception.retry_after, "3")

        self.server.calls.clear()
        self.server.reply = lambda call: (302, {}, {"Location": self.url + "/elsewhere"})
        with self.assertRaises(sc.SharedContextError):
            self.client.discover()
        self.assertEqual(len(self.server.calls), 1)

        self.server.reply = lambda call: (200, b"<html>")
        with self.assertRaisesRegex(sc.SharedContextError, "not JSON"):
            self.client.discover()

        gone = sc.SharedContextClient(token=TOKEN, base_url="http://127.0.0.1:1")
        with self.assertRaises(sc.SharedContextError) as caught:
            gone.discover()
        self.assertEqual(caught.exception.status, 0)
        self.assertNotIn(TOKEN, str(caught.exception))

    def test_credentials_resolve_like_ctx(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {"HOME": home, "USERPROFILE": home}, clear=True):
            folder = Path(home, ".config", "shared-context")
            folder.mkdir(parents=True)
            for name in ("token", "acme.token", "env.token"):
                Path(folder, name).write_text(f"sc_{name}\n")
            Path(home, "explicit").write_text("sc_explicit")
            cases = [
                ({}, {}, "sc_token"),
                ({"SHARED_CONTEXT_WORKSPACE": "env"}, {}, "sc_env.token"),
                ({"SHARED_CONTEXT_WORKSPACE": "env", "SHARED_CONTEXT_TOKEN": "sc_env"}, {}, "sc_env"),
                ({"SHARED_CONTEXT_TOKEN": "sc_env", "SHARED_CONTEXT_TOKEN_FILE": "~/explicit"}, {}, "sc_explicit"),
                ({"SHARED_CONTEXT_TOKEN": "sc_env"}, {"workspace": "acme"}, "sc_acme.token"),
                ({"SHARED_CONTEXT_TOKEN": "sc_env"}, {"workspace": "acme", "token": "sc_given"}, "sc_given"),
            ]
            for env, args, expected in cases:
                with self.subTest(expected), mock.patch.dict(os.environ, env):
                    sc.SharedContextClient(base_url=self.url, **args).discover()
                    self.assertEqual(self.last()["headers"]["Authorization"], "Bearer " + expected)
            for args in ({"workspace": "missing"}, {"workspace": "../acme"}, {"token": " "}, {"token": "a\nb"},
                         {"token": "a", "base_url": "ftp://x"}, {"token": "a", "base_url": "https://u:p@x"}):
                with self.subTest(args), self.assertRaises(ValueError):
                    sc.SharedContextClient(**args)
            with contextlib.suppress(KeyError):
                del os.environ["SHARED_CONTEXT_URL"]
            self.assertEqual(sc.SharedContextClient(token="a").base_url, sc.DEFAULT_URL)


if __name__ == "__main__":
    unittest.main()
