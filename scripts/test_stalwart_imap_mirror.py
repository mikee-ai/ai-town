#!/usr/bin/env python3
"""Unit tests for scripts/stalwart_imap_mirror.py (M4-F8.2).

Run:
  python3 -W error::ResourceWarning -m unittest scripts/test_stalwart_imap_mirror.py
"""

from __future__ import annotations

import email.parser
import http.server
import io
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
import warnings
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import stalwart_imap_mirror as mirror  # noqa: E402


class FakeResponse:
    def __init__(self, payload: dict, status: int = 200) -> None:
        self._body = json.dumps(payload).encode("utf-8")
        self.status = status

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc_info) -> bool:
        return False


class MiniImapServer:
    """Minimal RFC 3501 IMAP4 server supporting LOGIN, STARTTLS, SELECT, UID SEARCH, APPEND, CLOSE, LOGOUT."""

    def __init__(
        self,
        *,
        ssl_context: ssl.SSLContext | None = None,
        implicit_ssl: bool = False,
        emit_appenduid: bool = True,
        expected_user: str = "ch0110",
        expected_password: str = "super-imap-secret",
    ) -> None:
        self.ssl_context = ssl_context
        self.implicit_ssl = implicit_ssl
        self.emit_appenduid = emit_appenduid
        self.expected_user = expected_user
        self.expected_password = expected_password
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.stop_event = threading.Event()
        self.lock = threading.Lock()
        self.mailboxes: dict[str, list[tuple[int, bytes]]] = {"INBOX": []}
        self.next_uid = 101
        self.append_calls = 0
        self.search_calls = 0
        self.starttls_used = False
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.stop_event.set()
        try:
            self.sock.close()
        except OSError:
            pass
        self.thread.join(timeout=3.0)

    def __enter__(self):
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()

    def seed_message(self, mailbox: str, uid: int, raw_msg: bytes) -> None:
        with self.lock:
            self.mailboxes.setdefault(mailbox, []).append((uid, raw_msg))
            if uid >= self.next_uid:
                self.next_uid = uid + 1

    def _serve(self) -> None:
        self.sock.settimeout(0.2)
        while not self.stop_event.is_set():
            try:
                raw_conn, _ = self.sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            t = threading.Thread(target=self._handle_client, args=(raw_conn,), daemon=True)
            t.start()

    def _handle_client(self, raw_conn: socket.socket) -> None:
        conn: socket.socket = raw_conn
        if self.implicit_ssl and self.ssl_context is not None:
            try:
                conn = self.ssl_context.wrap_socket(raw_conn, server_side=True)
            except Exception:
                try:
                    raw_conn.close()
                except OSError:
                    pass
                return

        selected_mailbox = "INBOX"
        buf = b""

        def read_line() -> bytes | None:
            nonlocal buf
            while b"\r\n" not in buf:
                chunk = conn.recv(4096)
                if not chunk:
                    return None
                buf += chunk
            line, buf = buf.split(b"\r\n", 1)
            return line

        def read_exact(n: int) -> bytes:
            nonlocal buf
            while len(buf) < n:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
            data = buf[:n]
            buf = buf[n:]
            return data

        try:
            caps = "IMAP4rev1 UIDPLUS"
            if not self.implicit_ssl and self.ssl_context is not None:
                caps += " STARTTLS"
            conn.sendall(f"* OK [CAPABILITY {caps}] MiniIMAP ready\r\n".encode("ascii"))

            while True:
                line = read_line()
                if line is None:
                    break
                text = line.decode("utf-8", errors="replace")
                parts = text.split(" ", 2)
                if len(parts) < 2:
                    continue
                tag, cmd = parts[0], parts[1].upper()
                rest = parts[2] if len(parts) > 2 else ""

                if cmd == "CAPABILITY":
                    conn.sendall(f"* CAPABILITY {caps}\r\n{tag} OK CAPABILITY completed\r\n".encode("ascii"))
                elif cmd == "STARTTLS" and self.ssl_context is not None:
                    conn.sendall(f"{tag} OK Begin TLS negotiation now\r\n".encode("ascii"))
                    conn = self.ssl_context.wrap_socket(conn, server_side=True)
                    self.starttls_used = True
                elif cmd == "LOGIN":
                    tokens = re.findall(r'"([^"]*)"|(\S+)', rest)
                    vals = [a if a else b for a, b in tokens]
                    user = vals[0] if len(vals) > 0 else ""
                    pw = vals[1] if len(vals) > 1 else ""
                    if user == self.expected_user and pw == self.expected_password:
                        conn.sendall(f"{tag} OK LOGIN completed\r\n".encode("ascii"))
                    else:
                        conn.sendall(f"{tag} NO invalid credentials\r\n".encode("ascii"))
                elif cmd == "SELECT":
                    mbox = rest.strip().strip('"') or "INBOX"
                    selected_mailbox = mbox
                    with self.lock:
                        msgs = self.mailboxes.setdefault(mbox, [])
                        exists = len(msgs)
                    conn.sendall(
                        f"* {exists} EXISTS\r\n* OK [UIDVALIDITY 1] UIDs valid\r\n"
                        f"{tag} OK [READ-WRITE] SELECT completed\r\n".encode("ascii")
                    )
                elif cmd == "UID":
                    sub_parts = rest.split(" ", 1)
                    sub_cmd = sub_parts[0].upper()
                    sub_rest = sub_parts[1] if len(sub_parts) > 1 else ""
                    if sub_cmd == "SEARCH":
                        self.search_calls += 1
                        # Expect: HEADER Message-ID "<id>" (optional CHARSET UTF-8)
                        match = re.search(r'HEADER\s+Message-ID\s+"?([^"\r\n]+)"?', sub_rest, re.IGNORECASE)
                        target_id = match.group(1).strip() if match else ""
                        matched_uids: list[str] = []
                        with self.lock:
                            for uid, raw_msg in self.mailboxes.get(selected_mailbox, []):
                                parsed = email.parser.BytesParser().parsebytes(raw_msg)
                                msg_id = str(parsed.get("Message-ID") or "").strip()
                                if msg_id == target_id:
                                    matched_uids.append(str(uid))
                        uid_line = (" " + " ".join(matched_uids)) if matched_uids else ""
                        conn.sendall(f"* SEARCH{uid_line}\r\n{tag} OK UID SEARCH completed\r\n".encode("ascii"))
                    else:
                        conn.sendall(f"{tag} BAD unsupported UID subcommand\r\n".encode("ascii"))
                elif cmd == "APPEND":
                    lit_match = re.search(r"\{(\d+)\}$", rest.strip())
                    if not lit_match:
                        conn.sendall(f"{tag} BAD missing literal size\r\n".encode("ascii"))
                        continue
                    mbox = rest.strip().split(" ", 1)[0].strip('"') or selected_mailbox
                    size = int(lit_match.group(1))
                    conn.sendall(b"+ Ready for literal data\r\n")
                    msg_bytes = read_exact(size)
                    # Consume trailing CRLF after literal
                    _ = read_line()
                    with self.lock:
                        uid = self.next_uid
                        self.next_uid += 1
                        self.mailboxes.setdefault(mbox, []).append((uid, msg_bytes))
                        self.append_calls += 1
                    if self.emit_appenduid:
                        conn.sendall(f"{tag} OK [APPENDUID 1 {uid}] APPEND completed\r\n".encode("ascii"))
                    else:
                        conn.sendall(f"{tag} OK APPEND completed\r\n".encode("ascii"))
                elif cmd == "CLOSE":
                    conn.sendall(f"{tag} OK CLOSE completed\r\n".encode("ascii"))
                elif cmd == "LOGOUT":
                    conn.sendall(f"* BYE IMAP4rev1 Server logging out\r\n{tag} OK LOGOUT completed\r\n".encode("ascii"))
                    break
                else:
                    conn.sendall(f"{tag} OK {cmd} completed\r\n".encode("ascii"))
        except Exception:
            pass
        finally:
            for s in (conn, raw_conn):
                try:
                    s.close()
                except OSError:
                    pass


def _make_mailboxes_file(directory: Path, *, mode: int = 0o600, password: str = "super-imap-secret") -> Path:
    path = directory / "mailboxes.json"
    path.write_text(
        json.dumps(
            {
                "mailboxes": [
                    {
                        "channel": 110,
                        "username": "ch0110",
                        "password": password,
                        "primaryEmail": "ch0110@aitown.tv",
                        "name": "Maya Lin",
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    os.chmod(path, mode)
    return path


def _make_token_file(directory: Path, *, mode: int = 0o600, token: str = "super-admin-token-xyz") -> Path:
    path = directory / "admin.tok"
    path.write_text(token + "\n", encoding="utf-8")
    os.chmod(path, mode)
    return path


def _sample_item(**overrides):
    item = {
        "commId": "comm-1001",
        "channelNumber": 110,
        "toAddress": "ch0110@aitown.tv",
        "fromAddress": "ch0442@aitown.tv",
        "subject": "Morning coffee",
        "body": "Want to grab a cortado at 9?",
        "externalId": "<ext-1001@aitown.tv>",
        "senderAuthenticated": True,
        "createdAt": 1_800_000_000_000,
    }
    item.update(overrides)
    return item


class SecurityAndValidationTests(unittest.TestCase):
    def test_mailboxes_file_requires_0600(self):
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            mb = _make_mailboxes_file(tmp, mode=0o644)
            tok = _make_token_file(tmp, mode=0o600)
            stdout_buf = io.StringIO()
            stderr_buf = io.StringIO()
            with redirect_stdout(stdout_buf), redirect_stderr(stderr_buf):
                code = mirror.main(
                    ["--once", "--mailboxes-path", str(mb), "--token-file", str(tok)],
                    environ={},
                )
            self.assertEqual(code, 2)
            self.assertIn("0600", stderr_buf.getvalue())
            self.assertNotIn("super-imap-secret", stdout_buf.getvalue() + stderr_buf.getvalue())
            self.assertNotIn("super-admin-token-xyz", stdout_buf.getvalue() + stderr_buf.getvalue())

    def test_token_file_requires_0600(self):
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            mb = _make_mailboxes_file(tmp, mode=0o600)
            tok = _make_token_file(tmp, mode=0o644)
            stdout_buf = io.StringIO()
            stderr_buf = io.StringIO()
            with redirect_stdout(stdout_buf), redirect_stderr(stderr_buf):
                code = mirror.main(
                    ["--once", "--mailboxes-path", str(mb), "--token-file", str(tok)],
                    environ={},
                )
            self.assertEqual(code, 2)
            self.assertIn("0600", stderr_buf.getvalue())
            self.assertNotIn("super-imap-secret", stdout_buf.getvalue() + stderr_buf.getvalue())
            self.assertNotIn("super-admin-token-xyz", stdout_buf.getvalue() + stderr_buf.getvalue())

    def test_non_loopback_http_base_url_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            mb = _make_mailboxes_file(tmp, mode=0o600)
            tok = _make_token_file(tmp, mode=0o600)
            stderr_buf = io.StringIO()
            with redirect_stderr(stderr_buf):
                code = mirror.main(
                    [
                        "--once",
                        "--base-url",
                        "http://aitown.tv",
                        "--mailboxes-path",
                        str(mb),
                        "--token-file",
                        str(tok),
                    ],
                    environ={},
                )
            self.assertEqual(code, 2)
            self.assertIn("https", stderr_buf.getvalue().lower())

    def test_allow_insecure_localhost_rejected_for_non_loopback_imap(self):
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            mb = _make_mailboxes_file(tmp, mode=0o600)
            tok = _make_token_file(tmp, mode=0o600)
            stderr_buf = io.StringIO()
            with redirect_stderr(stderr_buf):
                code = mirror.main(
                    [
                        "--once",
                        "--imap-host",
                        "mail.aitown.tv",
                        "--allow-insecure-localhost",
                        "--mailboxes-path",
                        str(mb),
                        "--token-file",
                        str(tok),
                    ],
                    environ={},
                )
            self.assertEqual(code, 2)
            self.assertIn("loopback", stderr_buf.getvalue().lower())

    def test_build_rfc5322_message_rejects_crlf_headers(self):
        for field, bad_val in (
            ("fromAddress", "a@aitown.tv\r\nBcc: evil@example.com"),
            ("toAddress", "ch0110@aitown.tv\nX-Inject: 1"),
            ("subject", "Hello\r\nBcc: evil@example.com"),
            ("externalId", "<abc@aitown.tv>\r\nX-Bad: 1"),
            ("commId", "comm-1\nX-Bad: 1"),
        ):
            with self.subTest(field=field):
                item = _sample_item(**{field: bad_val})
                with self.assertRaises(mirror.MirrorError):
                    mirror.build_rfc5322_message(item)

    def test_secret_redaction_strips_mailbox_password_and_token_from_errors(self):
        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            mb = _make_mailboxes_file(tmp, mode=0o600, password="pw-leak-must-not-show")
            lookup, mb_secrets = mirror.load_mailboxes(mb)
            admin_tok = "tok-leak-must-not-show"
            all_secrets = [*mb_secrets, admin_tok]

            class FailingClient:
                def get_pending(self, *, channel=None, limit=30):
                    return {"ok": True, "items": [_sample_item()]}

                def ack_mirrored(self, comm_id, *, imap_uid=None, mailbox="INBOX"):
                    raise RuntimeError(f"ack failed with {admin_tok}")

            def failing_connector(**kwargs):
                raise RuntimeError(f"imap auth failed with {kwargs['password']} and {admin_tok}")

            summary = mirror.mirror_once(
                FailingClient(),  # type: ignore[arg-type]
                lookup,
                secrets=all_secrets,
                connector=failing_connector,
            )
            self.assertFalse(summary["ok"])
            self.assertEqual(summary["errorCount"], 1)
            err_text = summary["errors"][0]["error"]
            self.assertNotIn("pw-leak-must-not-show", err_text)
            self.assertNotIn("tok-leak-must-not-show", err_text)
            self.assertIn("***", err_text)


class ImapMirrorIntegrationTests(unittest.TestCase):
    def _make_fake_client(self, items: list[dict]):
        acks: list[dict] = []

        def opener(request, timeout=None):
            if request.full_url.endswith("/mirror/ack"):
                body = json.loads(request.data.decode("utf-8"))
                acks.append(body)
                return FakeResponse(
                    {
                        "ok": True,
                        "commId": body["commId"],
                        "alreadyMirrored": False,
                        "imapUid": body.get("imapUid"),
                        "mailbox": body.get("mailbox", "INBOX"),
                    }
                )
            return FakeResponse({"ok": True, "items": items, "count": len(items)})

        client = mirror.MirrorClient("http://127.0.0.1:8808", "secret-tok", opener=opener)
        return client, acks

    def test_append_appenduid_and_ack_and_idempotent_duplicate_skip(self):
        with tempfile.TemporaryDirectory() as tmp_str, MiniImapServer() as srv:
            tmp = Path(tmp_str)
            mb = _make_mailboxes_file(tmp, mode=0o600)
            tok = _make_token_file(tmp, mode=0o600)
            lookup, secrets = mirror.load_mailboxes(mb)
            item = _sample_item()
            client, acks = self._make_fake_client([item])

            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always", ResourceWarning)
                summary1 = mirror.mirror_once(
                    client,
                    lookup,
                    imap_host="127.0.0.1",
                    imap_port=srv.port,
                    secrets=[*secrets, "secret-tok"],
                )
                # Second pass with the same un-acked item must find Message-ID via UID SEARCH and NOT APPEND again
                summary2 = mirror.mirror_once(
                    client,
                    lookup,
                    imap_host="127.0.0.1",
                    imap_port=srv.port,
                    secrets=[*secrets, "secret-tok"],
                )
            self.assertEqual([w for w in caught if issubclass(w.category, ResourceWarning)], [])

            self.assertTrue(summary1["ok"])
            self.assertEqual(summary1["mirroredCount"], 1)
            self.assertEqual(summary1["deduplicatedCount"], 0)
            self.assertEqual(summary1["items"][0]["imapUid"], 101)

            self.assertTrue(summary2["ok"])
            self.assertEqual(summary2["mirroredCount"], 0)
            self.assertEqual(summary2["deduplicatedCount"], 1)
            self.assertEqual(summary2["items"][0]["imapUid"], 101)
            self.assertEqual(srv.append_calls, 1)
            self.assertEqual(len(acks), 2)
            self.assertEqual(acks[0], {"commId": "comm-1001", "mailbox": "INBOX", "imapUid": 101})
            self.assertEqual(acks[1], {"commId": "comm-1001", "mailbox": "INBOX", "imapUid": 101})

            # Verify RFC 5322 headers on stored message
            stored_uid, stored_bytes = srv.mailboxes["INBOX"][0]
            self.assertEqual(stored_uid, 101)
            parsed = email.parser.BytesParser().parsebytes(stored_bytes)
            self.assertEqual(parsed["Message-ID"], "<ext-1001@aitown.tv>")
            self.assertEqual(parsed["X-AITown-Comm-Id"], "comm-1001")
            self.assertEqual(parsed["X-AITown-Sender-Authenticated"], "true")
            self.assertEqual(parsed["Subject"], "Morning coffee")

            # Also verify CLI --json purity against a real local HTTP server
            received_acks: list[dict] = []

            class AdminHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format, *args):
                    return

                def do_GET(self):
                    if self.path.startswith("/admin-api/comms/stalwart/mirror/pending"):
                        body = json.dumps({"ok": True, "items": [item], "count": 1}).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    self.send_response(404)
                    self.end_headers()

                def do_POST(self):
                    length = int(self.headers.get("Content-Length") or "0")
                    payload = json.loads(self.rfile.read(length).decode("utf-8"))
                    received_acks.append(payload)
                    body = json.dumps(
                        {
                            "ok": True,
                            "commId": payload["commId"],
                            "alreadyMirrored": True,
                            "imapUid": payload["imapUid"],
                            "mailbox": payload["mailbox"],
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), AdminHandler)
            th = threading.Thread(target=httpd.serve_forever, daemon=True)
            th.start()
            try:
                script_path = str(Path(__file__).resolve().parent / "stalwart_imap_mirror.py")
                proc = subprocess.run(
                    [
                        sys.executable,
                        "-W",
                        "error::ResourceWarning",
                        script_path,
                        "--once",
                        "--base-url",
                        f"http://127.0.0.1:{httpd.server_address[1]}",
                        "--token-file",
                        str(tok),
                        "--mailboxes-path",
                        str(mb),
                        "--imap-host",
                        "127.0.0.1",
                        "--imap-port",
                        str(srv.port),
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual(proc.stderr, "")
                out_json = json.loads(proc.stdout)
                self.assertTrue(out_json["ok"])
                self.assertEqual(out_json["deduplicatedCount"], 1)
                self.assertEqual(len(received_acks), 1)
                self.assertNotIn("super-imap-secret", proc.stdout + proc.stderr)
                self.assertNotIn("super-admin-token-xyz", proc.stdout + proc.stderr)
            finally:
                httpd.shutdown()
                httpd.server_close()
                th.join(timeout=2.0)

    def test_appenduid_fallback_to_uid_search_and_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp_str, MiniImapServer(emit_appenduid=False) as srv:
            tmp = Path(tmp_str)
            mb = _make_mailboxes_file(tmp, mode=0o600)
            lookup, _ = mirror.load_mailboxes(mb)
            # Item without externalId uses normalized <commId@aitown.tv>
            item = _sample_item(externalId=None, commId="comm-noext-7")
            client, acks = self._make_fake_client([item])

            dry = mirror.mirror_once(
                client,
                lookup,
                imap_host="127.0.0.1",
                imap_port=srv.port,
                dry_run=True,
            )
            self.assertTrue(dry["ok"])
            self.assertTrue(dry["dryRun"])
            self.assertEqual(dry["items"][0]["messageId"], "<comm-noext-7@aitown.tv>")
            self.assertEqual(srv.append_calls, 0)
            self.assertEqual(acks, [])

            live = mirror.mirror_once(
                client,
                lookup,
                imap_host="127.0.0.1",
                imap_port=srv.port,
                dry_run=False,
            )
            self.assertTrue(live["ok"])
            self.assertEqual(live["mirroredCount"], 1)
            self.assertEqual(live["items"][0]["imapUid"], 101)
            self.assertEqual(srv.append_calls, 1)
            self.assertEqual(len(acks), 1)

    def test_starttls_and_imap_ssl_with_ephemeral_ca(self):
        openssl = shutil.which("openssl")
        self.assertIsNotNone(openssl, "openssl required for TLS IMAP test")

        with tempfile.TemporaryDirectory() as tmp_str:
            tmp = Path(tmp_str)
            ca_key = tmp / "ca.key"
            ca_crt = tmp / "ca.pem"
            ca_ext = tmp / "ca.ext"
            ca_ext.write_text(
                "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n"
                "[dn]\nCN=TestImapCA\n"
                "[v3_ca]\nbasicConstraints=critical,CA:TRUE\n"
                "keyUsage=critical,keyCertSign,cRLSign\n"
                "subjectKeyIdentifier=hash\n"
                "authorityKeyIdentifier=keyid:always,issuer\n",
                encoding="utf-8",
            )
            subprocess.run(
                [openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(ca_key), "-out", str(ca_crt), "-days", "7", "-config", str(ca_ext), "-extensions", "v3_ca"],
                check=True,
                capture_output=True,
            )
            srv_key = tmp / "srv.key"
            srv_csr = tmp / "srv.csr"
            srv_crt = tmp / "srv.pem"
            ext = tmp / "srv.ext"
            ext.write_text(
                "basicConstraints=CA:FALSE\n"
                "keyUsage=critical,digitalSignature,keyEncipherment\n"
                "extendedKeyUsage=serverAuth\n"
                "subjectKeyIdentifier=hash\n"
                "authorityKeyIdentifier=keyid,issuer\n"
                "subjectAltName=IP:127.0.0.1,DNS:localhost\n",
                encoding="utf-8",
            )
            subprocess.run([openssl, "req", "-newkey", "rsa:2048", "-nodes", "-keyout", str(srv_key), "-out", str(srv_csr), "-subj", "/CN=127.0.0.1"], check=True, capture_output=True)
            subprocess.run([openssl, "x509", "-req", "-in", str(srv_csr), "-CA", str(ca_crt), "-CAkey", str(ca_key), "-CAcreateserial", "-out", str(srv_crt), "-days", "7", "-extfile", str(ext)], check=True, capture_output=True)

            srv_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            srv_ctx.load_cert_chain(certfile=str(srv_crt), keyfile=str(srv_key))
            mb = _make_mailboxes_file(tmp, mode=0o600)
            lookup, _ = mirror.load_mailboxes(mb)
            item = _sample_item(commId="comm-tls-1", externalId="<tls-1@aitown.tv>")
            client, acks = self._make_fake_client([item])

            with MiniImapServer(ssl_context=srv_ctx, implicit_ssl=True) as ssl_srv:
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always", ResourceWarning)
                    res = mirror.mirror_once(
                        client,
                        lookup,
                        imap_host="127.0.0.1",
                        imap_port=ssl_srv.port,
                        use_ssl=True,
                        ca_file=str(ca_crt),
                    )
                self.assertEqual([w for w in caught if issubclass(w.category, ResourceWarning)], [])
                self.assertTrue(res["ok"], res.get("errors"))
                self.assertEqual(res["mirroredCount"], 1)
                self.assertEqual(len(acks), 1)

            item2 = _sample_item(commId="comm-tls-2", externalId="<tls-2@aitown.tv>")
            client2, acks2 = self._make_fake_client([item2])
            with MiniImapServer(ssl_context=srv_ctx, implicit_ssl=False) as starttls_srv:
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always", ResourceWarning)
                    res2 = mirror.mirror_once(
                        client2,
                        lookup,
                        imap_host="127.0.0.1",
                        imap_port=starttls_srv.port,
                        starttls=True,
                        ca_file=str(ca_crt),
                    )
                self.assertEqual([w for w in caught if issubclass(w.category, ResourceWarning)], [])
                self.assertTrue(res2["ok"], res2.get("errors"))
                self.assertTrue(starttls_srv.starttls_used)
                self.assertEqual(res2["mirroredCount"], 1)
                self.assertEqual(len(acks2), 1)


if __name__ == "__main__":
    unittest.main()
