#!/usr/bin/env python3
"""Unit tests for scripts/cohort_onboard.py."""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import cohort_onboard as co_cli  # noqa: E402
from computer_orchestrator import OrchestratorError  # noqa: E402


class FakeResponse:
    def __init__(self, body: str, status: int = 200) -> None:
        self._body = body.encode("utf-8")
        self.status = status

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class CohortCliParsingTests(unittest.TestCase):
    def test_parse_channels_valid_and_dedup(self):
        self.assertEqual(co_cli.parse_channels_arg("110, 111, 110"), [110, 111])
        self.assertEqual(co_cli.parse_channels_arg([1, 1620]), [1, 1620])

    def test_parse_channels_rejects_invalid(self):
        for bad in ("", "0", "1621", "110,abc", "-3"):
            with self.assertRaises(co_cli.CohortError):
                co_cli.parse_channels_arg(bad)

    def test_proxy_map_enforces_0600_and_redacts_creds(self):
        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "proxy.json"
            pm.write_text(json.dumps({"110": "http://u1:supersecretpw@10.0.0.5:3128"}), encoding="utf-8")
            os.chmod(pm, 0o644)
            with self.assertRaises(co_cli.CohortError) as cm:
                co_cli.load_proxy_map_summary(pm)
            self.assertIn("0600", str(cm.exception))

            os.chmod(pm, 0o700)
            with self.assertRaises(co_cli.CohortError) as cm_exec:
                co_cli.load_proxy_map_summary(pm)
            self.assertIn("0600", str(cm_exec.exception))

            os.chmod(pm, 0o600)
            parsed, secrets = co_cli.load_proxy_map_summary(pm)
            self.assertIn("110", parsed)
            self.assertIn("supersecretpw", secrets)


class CohortClientAndMainTests(unittest.TestCase):
    def test_status_get_uses_header_auth_and_json_output(self):
        seen: list[dict] = []

        def opener(req, timeout=30):
            seen.append({
                "url": req.full_url,
                "method": req.get_method(),
                "headers": {k.lower(): v for k, v in req.header_items()},
            })
            return FakeResponse(
                json.dumps({
                    "ok": True,
                    "totalResidents": 1620,
                    "computersProvisioned": 5,
                    "mailboxesReady": 5,
                    "activeComputers": 1,
                    "quarantinedComputers": 0,
                    "byHub": {"ballantyne": {"total": 270, "computersProvisioned": 5, "mailboxesReady": 5}},
                    "missingChannels": [112],
                })
            )

        with tempfile.TemporaryDirectory() as tmp:
            tok = Path(tmp) / "tok"
            tok.write_text("admin-tok-xyz\n", encoding="utf-8")
            os.chmod(tok, 0o600)
            client = co_cli.CohortClient("https://aitown.tv", "admin-tok-xyz", opener=opener)
            out = io.StringIO()
            with redirect_stdout(out):
                code = co_cli.main(
                    ["--status", "--hub", "ballantyne", "--json", "--base-url", "https://aitown.tv"],
                    client=client,
                )
        self.assertEqual(code, 0)
        self.assertEqual(seen[0]["method"], "GET")
        self.assertEqual(seen[0]["url"], "https://aitown.tv/admin-api/cohort/status?hubSlug=ballantyne")
        self.assertEqual(seen[0]["headers"]["x-admin-token"], "admin-tok-xyz")
        parsed = json.loads(out.getvalue())
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["totalResidents"], 1620)

    def test_onboard_post_and_dry_run_flags(self):
        requests_seen: list[dict] = []

        def opener(req, timeout=30):
            body = json.loads(req.data.decode("utf-8"))
            requests_seen.append({"url": req.full_url, "body": body})
            return FakeResponse(
                json.dumps({
                    "ok": True,
                    "dryRun": body["dryRun"],
                    "provisioned": 0 if body["dryRun"] else 2,
                    "alreadyReady": 0,
                    "results": [
                        {"channelNumber": 110, "status": "would_provision" if body["dryRun"] else "provisioned"},
                        {"channelNumber": 111, "status": "would_provision" if body["dryRun"] else "provisioned"},
                    ],
                })
            )

        with tempfile.TemporaryDirectory() as tmp:
            tok = Path(tmp) / "tok"
            tok.write_text("tok-999\n", encoding="utf-8")
            os.chmod(tok, 0o600)
            pm = Path(tmp) / "proxy.json"
            pm.write_text(json.dumps({"110": "http://u1:proxysecret99@10.0.0.1:3128"}), encoding="utf-8")
            os.chmod(pm, 0o600)

            client = co_cli.CohortClient("http://127.0.0.1:8808", "tok-999", opener=opener)
            out = io.StringIO()
            with redirect_stdout(out):
                code = co_cli.main(
                    [
                        "--channels", "110,111",
                        "--dry-run",
                        "--base-url", "http://127.0.0.1:8808",
                        "--proxy-map-file", str(pm),
                        "--json",
                    ],
                    client=client,
                )
        self.assertEqual(code, 0)
        self.assertEqual(requests_seen[0]["url"], "http://127.0.0.1:8808/admin-api/cohort/onboard")
        self.assertEqual(requests_seen[0]["body"], {"dryRun": True, "channels": [110, 111]})
        parsed = json.loads(out.getvalue())
        self.assertEqual(parsed["localProxyMap"]["coveredChannels"], [110])
        self.assertEqual(parsed["localProxyMap"]["missingChannels"], [111])
        self.assertNotIn("proxysecret99", out.getvalue())

    def test_rejects_non_loopback_http_and_loose_token_with_exit_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok_ok = Path(tmp) / "tok_ok"
            tok_ok.write_text("secret-tok-123\n", encoding="utf-8")
            os.chmod(tok_ok, 0o600)
            err = io.StringIO()
            with redirect_stderr(err):
                code = co_cli.main(
                    ["--channels", "110", "--base-url", "http://aitown.tv", "--token-file", str(tok_ok)],
                    environ={},
                )
            self.assertEqual(code, 2)
            self.assertIn("https outside loopback", err.getvalue())
            self.assertNotIn("secret-tok-123", err.getvalue())

            tok_bad = Path(tmp) / "tok_bad"
            tok_bad.write_text("secret-tok-123\n", encoding="utf-8")
            os.chmod(tok_bad, 0o644)
            err2 = io.StringIO()
            with redirect_stderr(err2):
                code2 = co_cli.main(
                    ["--channels", "110", "--base-url", "https://aitown.tv", "--token-file", str(tok_bad)],
                    environ={},
                )
            self.assertEqual(code2, 2)
            self.assertIn("0600", err2.getvalue())
            self.assertNotIn("secret-tok-123", err2.getvalue())

    def test_http_error_and_ok_false_exit_1_with_redaction(self):
        def err_opener(req, timeout=30):
            raise urllib.error.HTTPError(
                req.full_url,
                400,
                "Bad Request",
                None,
                io.BytesIO(b'{"ok": false, "error": "invalid channels"}'),
            )

        client = co_cli.CohortClient("https://aitown.tv", "secret-tok", opener=err_opener)
        err = io.StringIO()
        with redirect_stderr(err):
            code = co_cli.main(["--hub", "ballantyne", "--count", "2"], client=client)
        self.assertEqual(code, 1)
        self.assertIn("Convex HTTP 400", err.getvalue())

        def ok_false_opener(req, timeout=30):
            return FakeResponse(json.dumps({"ok": False, "error": "blocked"}))

        client2 = co_cli.CohortClient("https://aitown.tv", "secret-tok", opener=ok_false_opener)
        err2 = io.StringIO()
        with redirect_stderr(err2):
            code2 = co_cli.main(["--status"], client=client2)
        self.assertEqual(code2, 1)
        self.assertIn("blocked", err2.getvalue())

    def test_format_status_text_supports_dict_and_list_by_hub(self):
        dict_text = co_cli.format_status_text({
            "totalResidents": 108,
            "computersProvisioned": 5,
            "mailboxesReady": 5,
            "activeComputers": 1,
            "quarantinedComputers": 0,
            "byHub": {"ballantyne": {"total": 27, "computersProvisioned": 5, "mailboxesReady": 5}},
        })
        self.assertIn("hub=ballantyne: total=27 computers=5 mailboxes=5", dict_text)

        list_text = co_cli.format_status_text({
            "totalResidents": 108,
            "computersProvisioned": 5,
            "mailboxesReady": 5,
            "activeComputers": 1,
            "quarantinedComputers": 0,
            "byHub": [{"slug": "ballantyne", "total": 27, "computersProvisioned": 5, "mailboxesReady": 5}],
        })
        self.assertIn("hub=ballantyne: total=27 computers=5 mailboxes=5", list_text)

    def test_hub_and_count_payload_and_validation(self):
        requests_seen: list[dict] = []

        def opener(req, timeout=30):
            body = json.loads(req.data.decode("utf-8"))
            requests_seen.append(body)
            return FakeResponse(
                json.dumps({
                    "ok": True,
                    "dryRun": body["dryRun"],
                    "provisioned": 0,
                    "alreadyReady": 0,
                    "results": [
                        {"channelNumber": 110, "status": "would_provision"},
                        {"channelNumber": 111, "status": "would_provision"},
                    ],
                })
            )

        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "proxy.json"
            pm.write_text(json.dumps({"110": "http://u1:pw@10.0.0.1:3128"}), encoding="utf-8")
            os.chmod(pm, 0o600)

            client = co_cli.CohortClient("https://aitown.tv", "secret-tok", opener=opener)
            out = io.StringIO()
            with redirect_stdout(out):
                code = co_cli.main(
                    ["--hub", "ballantyne", "--count", "2", "--dry-run", "--proxy-map-file", str(pm), "--json"],
                    client=client,
                )
        self.assertEqual(code, 0)
        self.assertEqual(requests_seen[0], {"dryRun": True, "hubSlug": "ballantyne", "count": 2})
        parsed = json.loads(out.getvalue())
        self.assertEqual(parsed["localProxyMap"]["coveredChannels"], [110])
        self.assertEqual(parsed["localProxyMap"]["missingChannels"], [111])

        for bad_args in (
            ["--hub", "ballantyne", "--count", "0"],
            ["--hub", "ballantyne", "--count", "-3"],
            ["--hub", "   ", "--count", "2"],
        ):
            err = io.StringIO()
            with redirect_stderr(err):
                bad_code = co_cli.main(bad_args, client=client)
            self.assertEqual(bad_code, 2)
            self.assertIn("error:", err.getvalue())


if __name__ == "__main__":
    unittest.main()
