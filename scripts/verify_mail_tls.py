#!/usr/bin/env python3
"""Verify mail.aitown.tv TLS (HTTPS :443, SMTP :587 STARTTLS) and MTA-STS policy.

Fails closed on untrusted, expired, or hostname-mismatched certificates.
"""

from __future__ import annotations

import argparse
import json
import os
import smtplib
import socket
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Sequence

DEFAULT_HOST = "mail.aitown.tv"
DEFAULT_HTTPS_PORT = 443
DEFAULT_SMTP_PORT = 587
DEFAULT_MTA_STS_URL = "https://mta-sts.aitown.tv/.well-known/mta-sts.txt"
DEFAULT_TIMEOUT_SEC = 10.0


def _resolve_ca_file(ca_file: str | None) -> str | None:
    resolved = (
        (ca_file or "").strip()
        or (os.environ.get("AITOWN_SMTP_CA_FILE") or "").strip()
        or (os.environ.get("SSL_CERT_FILE") or "").strip()
    )
    return resolved or None


def _inspect_peer_cert(cert: dict[str, Any] | None, *, now_epoch: float | None = None) -> dict[str, Any]:
    if not cert:
        raise ssl.SSLError("peer presented no certificate")
    now = time.time() if now_epoch is None else float(now_epoch)
    not_after_str = cert.get("notAfter")
    if not not_after_str:
        raise ssl.SSLError("certificate missing notAfter")
    not_after = ssl.cert_time_to_seconds(not_after_str)
    if not_after <= now:
        raise ssl.SSLError(f"certificate expired at {not_after_str}")
    not_before_str = cert.get("notBefore")
    if not_before_str:
        not_before = ssl.cert_time_to_seconds(not_before_str)
        if not_before > now:
            raise ssl.SSLError(f"certificate not valid until {not_before_str}")
    days_remaining = int((not_after - now) // 86400)
    san = [f"{kind}:{val}" for kind, val in cert.get("subjectAltName", ())]
    return {
        "notAfter": not_after_str,
        "daysRemaining": days_remaining,
        "san": san,
    }


def probe_https_tls(
    host: str,
    port: int = DEFAULT_HTTPS_PORT,
    *,
    server_name: str | None = None,
    ca_file: str | None = None,
    timeout: float = DEFAULT_TIMEOUT_SEC,
) -> dict[str, Any]:
    target_name = (server_name or host).strip()
    resolved_ca = _resolve_ca_file(ca_file)
    try:
        ctx = ssl.create_default_context(cafile=resolved_ca)
        with socket.create_connection((host, int(port)), timeout=timeout) as raw_sock:
            with ctx.wrap_socket(raw_sock, server_hostname=target_name) as tls_sock:
                cert_info = _inspect_peer_cert(tls_sock.getpeercert())
        return {
            "ok": True,
            "host": host,
            "port": int(port),
            "serverName": target_name,
            **cert_info,
        }
    except (ssl.SSLError, OSError, ValueError) as exc:
        return {
            "ok": False,
            "host": host,
            "port": int(port),
            "serverName": target_name,
            "error": str(exc),
        }


def probe_smtp_starttls(
    host: str,
    port: int = DEFAULT_SMTP_PORT,
    *,
    server_name: str | None = None,
    ca_file: str | None = None,
    timeout: float = DEFAULT_TIMEOUT_SEC,
) -> dict[str, Any]:
    target_name = (server_name or host).strip()
    resolved_ca = _resolve_ca_file(ca_file)
    try:
        ctx = ssl.create_default_context(cafile=resolved_ca)
        with smtplib.SMTP(host, int(port), timeout=timeout) as client:
            client._host = target_name
            code, _ = client.starttls(context=ctx)
            cert = client.sock.getpeercert() if client.sock else None
            cert_info = _inspect_peer_cert(cert)
        return {
            "ok": True,
            "host": host,
            "port": int(port),
            "serverName": target_name,
            "starttlsCode": int(code),
            **cert_info,
        }
    except (ssl.SSLError, smtplib.SMTPException, OSError, ValueError) as exc:
        return {
            "ok": False,
            "host": host,
            "port": int(port),
            "serverName": target_name,
            "error": str(exc),
        }


def probe_mta_sts(
    url: str = DEFAULT_MTA_STS_URL,
    *,
    ca_file: str | None = None,
    timeout: float = DEFAULT_TIMEOUT_SEC,
) -> dict[str, Any]:
    parsed = urllib.parse.urlsplit(str(url or ""))
    if parsed.scheme != "https":
        return {"ok": False, "url": url, "error": "MTA-STS URL must use https"}
    resolved_ca = _resolve_ca_file(ca_file)
    try:
        ctx = ssl.create_default_context(cafile=resolved_ca)
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            status = int(getattr(resp, "status", 200))
            body = resp.read().decode("utf-8", errors="replace")
        if status != 200:
            return {"ok": False, "url": url, "status": status, "error": f"HTTP {status}"}
        lines = [line.strip() for line in body.splitlines() if line.strip()]
        has_version = any(line == "version: STSv1" for line in lines)
        mx_hosts = [line.split(":", 1)[1].strip() for line in lines if line.lower().startswith("mx:") and line.split(":", 1)[1].strip()]
        if not has_version or not mx_hosts:
            return {
                "ok": False,
                "url": url,
                "status": status,
                "error": "MTA-STS policy missing version: STSv1 or mx: record",
            }
        return {
            "ok": True,
            "url": url,
            "status": status,
            "hasStsV1": True,
            "mxHosts": mx_hosts,
        }
    except (ssl.SSLError, urllib.error.URLError, OSError, ValueError) as exc:
        return {"ok": False, "url": url, "error": str(exc)}


def verify_all(
    *,
    host: str = DEFAULT_HOST,
    https_port: int = DEFAULT_HTTPS_PORT,
    smtp_port: int = DEFAULT_SMTP_PORT,
    mta_sts_url: str = DEFAULT_MTA_STS_URL,
    ca_file: str | None = None,
    server_name: str | None = None,
    skip_mta_sts: bool = False,
    timeout: float = DEFAULT_TIMEOUT_SEC,
) -> dict[str, Any]:
    https_res = probe_https_tls(
        host, https_port, server_name=server_name, ca_file=ca_file, timeout=timeout
    )
    smtp_res = probe_smtp_starttls(
        host, smtp_port, server_name=server_name, ca_file=ca_file, timeout=timeout
    )
    checks: dict[str, Any] = {
        "https": https_res,
        "smtpStarttls": smtp_res,
    }
    if not skip_mta_sts:
        checks["mtaSts"] = probe_mta_sts(mta_sts_url, ca_file=ca_file, timeout=timeout)

    overall_ok = all(bool(item.get("ok")) for item in checks.values())
    return {
        "ok": overall_ok,
        "host": host,
        "serverName": (server_name or host).strip(),
        "checks": checks,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify mail.aitown.tv HTTPS, SMTP STARTTLS, and MTA-STS TLS health",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--https-port", type=int, default=DEFAULT_HTTPS_PORT)
    parser.add_argument("--smtp-port", type=int, default=DEFAULT_SMTP_PORT)
    parser.add_argument("--mta-sts-url", default=DEFAULT_MTA_STS_URL)
    parser.add_argument("--ca-file", default=None)
    parser.add_argument("--server-name", default=None)
    parser.add_argument("--skip-mta-sts", action="store_true")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SEC)
    parser.add_argument("--json", action="store_true")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    report = verify_all(
        host=args.host,
        https_port=args.https_port,
        smtp_port=args.smtp_port,
        mta_sts_url=args.mta_sts_url,
        ca_file=args.ca_file,
        server_name=args.server_name,
        skip_mta_sts=bool(args.skip_mta_sts),
        timeout=float(args.timeout),
    )
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        for name, res in report["checks"].items():
            status = "OK" if res.get("ok") else f"FAIL ({res.get('error', 'unknown')})"
            print(f"{name}: {status}")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
