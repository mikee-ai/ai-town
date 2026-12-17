#!/usr/bin/env python3
"""Unit tests for scripts/verify_mail_tls.py."""

from __future__ import annotations

import http.server
import io
import json
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import verify_mail_tls as vmt  # noqa: E402


def _generate_certs(tmp_dir: Path) -> dict[str, Path]:
    openssl = shutil.which("openssl")
    if not openssl:
        raise RuntimeError("openssl is required for TLS tests")

    ca_key = tmp_dir / "ca.key"
    ca_cert = tmp_dir / "ca.pem"
    ca_ext = tmp_dir / "ca.ext"
    ca_ext.write_text(
        "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n"
        "[dn]\nCN=Test-CA\n"
        "[v3_ca]\nbasicConstraints=critical,CA:TRUE\n"
        "keyUsage=critical,keyCertSign,cRLSign\n"
        "subjectKeyIdentifier=hash\n"
        "authorityKeyIdentifier=keyid:always,issuer\n",
        encoding="utf-8",
    )
    subprocess.run(
        [
            openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(ca_key), "-out", str(ca_cert),
            "-days", "30", "-config", str(ca_ext), "-extensions", "v3_ca",
        ],
        check=True,
        capture_output=True,
    )

    def sign(name: str, san: str, cn: str) -> tuple[Path, Path]:
        key = tmp_dir / f"{name}.key"
        csr = tmp_dir / f"{name}.csr"
        crt = tmp_dir / f"{name}.pem"
        ext = tmp_dir / f"{name}.ext"
        ext.write_text(
            "basicConstraints=CA:FALSE\n"
            "keyUsage=critical,digitalSignature,keyEncipherment\n"
            "extendedKeyUsage=serverAuth\n"
            "subjectKeyIdentifier=hash\n"
            "authorityKeyIdentifier=keyid,issuer\n"
            f"subjectAltName={san}\n",
            encoding="utf-8",
        )
        subprocess.run(
            [
                openssl, "req", "-newkey", "rsa:2048", "-nodes",
                "-keyout", str(key), "-out", str(csr),
                "-subj", f"/CN={cn}",
            ],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            [
                openssl, "x509", "-req", "-in", str(csr),
                "-CA", str(ca_cert), "-CAkey", str(ca_key), "-CAcreateserial",
                "-out", str(crt), "-days", "30", "-extfile", str(ext),
            ],
            check=True,
            capture_output=True,
        )
        return crt, key

    mail_crt, mail_key = sign("mail", "DNS:mail.aitown.tv,DNS:mta-sts.aitown.tv,IP:127.0.0.1", "mail.aitown.tv")
    wrong_crt, wrong_key = sign("wrong", "DNS:other.example.com", "other.example.com")

    untrusted_key = tmp_dir / "untrusted.key"
    untrusted_crt = tmp_dir / "untrusted.pem"
    subprocess.run(
        [
            openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(untrusted_key), "-out", str(untrusted_crt),
            "-days", "30", "-subj", "/CN=mail.aitown.tv",
        ],
        check=True,
        capture_output=True,
    )

    return {
        "ca": ca_cert,
        "mail_crt": mail_crt,
        "mail_key": mail_key,
        "wrong_crt": wrong_crt,
        "wrong_key": wrong_key,
        "untrusted_crt": untrusted_crt,
        "untrusted_key": untrusted_key,
    }


class _StartTlsServer:
    def __init__(self, cert_path: Path, key_path: Path) -> None:
        self.cert_path = cert_path
        self.key_path = key_path
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(5)
        self.port = self._sock.getsockname()[1]
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *args):
        self._stop.set()
        try:
            self._sock.close()
        except OSError:
            pass
        self._thread.join(timeout=2)

    def _serve(self) -> None:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=str(self.cert_path), keyfile=str(self.key_path))
        self._sock.settimeout(0.2)
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle, args=(conn, ctx), daemon=True).start()

    def _handle(self, conn: socket.socket, ctx: ssl.SSLContext) -> None:
        tls_conn: socket.socket = conn
        try:
            conn.sendall(b"220 mail.aitown.tv ESMTP\r\n")
            buf = b""
            while True:
                chunk = tls_conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
                while b"\r\n" in buf:
                    line, buf = buf.split(b"\r\n", 1)
                    cmd = line.decode("utf-8", errors="replace").strip()
                    upper = cmd.upper()
                    if upper.startswith("EHLO") or upper.startswith("HELO"):
                        tls_conn.sendall(b"250-mail.aitown.tv\r\n250 STARTTLS\r\n")
                    elif upper == "STARTTLS":
                        tls_conn.sendall(b"220 Ready to start TLS\r\n")
                        tls_conn = ctx.wrap_socket(tls_conn, server_side=True)
                    elif upper == "QUIT":
                        tls_conn.sendall(b"221 Bye\r\n")
                        return
                    else:
                        tls_conn.sendall(b"250 OK\r\n")
        except Exception:
            pass
        finally:
            for s in (tls_conn, conn):
                try:
                    s.close()
                except OSError:
                    pass


class _TlsHttpServer:
    def __init__(self, cert_path: Path, key_path: Path, body: str = "version: STSv1\nmode: testing\nmx: route1.mx.cloudflare.net\nmax_age: 86400\n") -> None:
        self.body = body

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self_h):  # noqa: N802
                self_h.send_response(200)
                self_h.send_header("Content-Type", "text/plain")
                self_h.end_headers()
                self_h.wfile.write(body.encode("utf-8"))

            def log_message(self_h, format, *args):  # noqa: A002
                return

        class SilentTlsHTTPServer(http.server.HTTPServer):
            def handle_error(self_s, request, client_address):
                return

        self.server = SilentTlsHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
        self.server.socket = ctx.wrap_socket(self.server.socket, server_side=True)
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()


class VerifyMailTlsTests(unittest.TestCase):
    def test_verify_all_passes_for_trusted_https_starttls_and_mta_sts(self):
        with tempfile.TemporaryDirectory() as tmp:
            certs = _generate_certs(Path(tmp))
            with _TlsHttpServer(certs["mail_crt"], certs["mail_key"]) as https_srv, _StartTlsServer(
                certs["mail_crt"], certs["mail_key"]
            ) as smtp_srv:
                out = io.StringIO()
                with redirect_stdout(out):
                    code = vmt.main([
                        "--host", "127.0.0.1",
                        "--server-name", "mail.aitown.tv",
                        "--https-port", str(https_srv.port),
                        "--smtp-port", str(smtp_srv.port),
                        "--mta-sts-url", f"https://127.0.0.1:{https_srv.port}/.well-known/mta-sts.txt",
                        "--ca-file", str(certs["ca"]),
                        "--json",
                    ])
                self.assertEqual(code, 0, out.getvalue())
                report = json.loads(out.getvalue())
                self.assertTrue(report["ok"])
                self.assertTrue(report["checks"]["https"]["ok"])
                self.assertTrue(report["checks"]["smtpStarttls"]["ok"])
                self.assertTrue(report["checks"]["mtaSts"]["ok"])
                self.assertGreaterEqual(report["checks"]["https"]["daysRemaining"], 1)

    def test_untrusted_and_hostname_mismatched_certs_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            certs = _generate_certs(Path(tmp))
            with _TlsHttpServer(certs["untrusted_crt"], certs["untrusted_key"]) as bad_https, _StartTlsServer(
                certs["wrong_crt"], certs["wrong_key"]
            ) as wrong_smtp:
                res_https = vmt.probe_https_tls(
                    "127.0.0.1",
                    bad_https.port,
                    server_name="mail.aitown.tv",
                    ca_file=str(certs["ca"]),
                )
                self.assertFalse(res_https["ok"])

                res_smtp = vmt.probe_smtp_starttls(
                    "127.0.0.1",
                    wrong_smtp.port,
                    server_name="mail.aitown.tv",
                    ca_file=str(certs["ca"]),
                )
                self.assertFalse(res_smtp["ok"])

                code = vmt.main([
                    "--host", "127.0.0.1",
                    "--server-name", "mail.aitown.tv",
                    "--https-port", str(bad_https.port),
                    "--smtp-port", str(wrong_smtp.port),
                    "--ca-file", str(certs["ca"]),
                    "--skip-mta-sts",
                ])
                self.assertEqual(code, 1)

    def test_invalid_mta_sts_policy_and_expired_cert_rejected(self):
        with self.assertRaises(ssl.SSLError):
            vmt._inspect_peer_cert({"notAfter": "Jan  1 00:00:00 2020 GMT"})

        with tempfile.TemporaryDirectory() as tmp:
            certs = _generate_certs(Path(tmp))
            with _TlsHttpServer(certs["mail_crt"], certs["mail_key"], body="version: STSv0\n") as bad_sts:
                res = vmt.probe_mta_sts(
                    f"https://127.0.0.1:{bad_sts.port}/.well-known/mta-sts.txt",
                    ca_file=str(certs["ca"]),
                )
                self.assertFalse(res["ok"])
                self.assertIn("STSv1", res["error"])


if __name__ == "__main__":
    unittest.main()
