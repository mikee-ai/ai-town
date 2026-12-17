#!/usr/bin/env python3
"""Phone-Farm <-> AI Town (`aitown.tv`) Identity Vault Sync & Gammu SMS Bridge.

Bridges `phone-farm` (real MNO/MVNO SIM ledger via `sim-bank.py`, Postgres
`accounts`/`persons`, and `sms-gateway.py` / `gammu` USB modems) to `aitown.tv`:

  1. `status`            : Compare `aitown.tv` vault & SMS outbox metrics with local
                           `phone-farm` SIM ledger / Postgres inventory (redacted).
  2. `sync-identities`   : Validate & push real SIMs (`sim-bank.py`, P11 non-VOIP)
                           and warmed Gmail accounts (`accounts` + `persons`) into
                           `POST /admin-api/pool/import` (`--dry-run` by default).
  3. `pump-sms`          : Inspect (`--dry-run`) or claim (`--live` / `PF_AITOWN_SMS_LIVE=1`)
                           queued SMS jobs from `/admin-api/comms/sms-claim`, send via
                           `SmsGateway` (`sms-gateway.py` -> `gammu`), and ack `/admin-api/comms/sms-ack`.
  4. `sms-recover`       : Requeue stale `sending` SMS claims (`POST /admin-api/comms/sms-recover`).
  5. `push-inbound`      : Forward an inbound modem SMS (`--payload-file`, `--stdin-json`,
                           or multi-part `gammu-smsd` `DECODED_1_TEXT` / `SMS_1..N_TEXT` +
                           `PHONE_ID` env) into `POST /admin-api/comms/inbound`.
  6. `sync-world-events` : Pull character location visits for `--channels` and write
                           idempotent JSONL / Postgres `world_events` bridge receipts.
  7. `run-tick`          : Execute `status` + `sms-recover` + `pump-sms` +
                           `sync-gps-fleet --apply` in one idempotent background sweep.

Security invariants:
  - No secrets, DSNs, phone numbers, emails, or SMS bodies are accepted as raw CLI
    flags (`--token`, `--dsn`, `--from`, `--to`, `--body` are rejected); pass files,
    stdin JSON, or environment variables (`AITOWN_ADMIN_TOKEN`, `DATABASE_URL`).
  - Token files (`--token-file` and `~/.aitown-admin-token`) enforce `0600` permissions.
  - Non-loopback plain `http://` base URLs are refused.
  - Prohibition P11 enforced via `sim-bank.py` & `sms-gateway.py` before network I/O.
  - All stdout and stderr JSON output is scrubbed of secrets, emails, and full phones.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, time, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

TOLL_FREE_NPAS = frozenset({"800", "833", "844", "855", "866", "877", "888"})
NON_GEO_NPAS = frozenset(
    {
        "500",
        "521",
        "522",
        "523",
        "524",
        "525",
        "526",
        "527",
        "528",
        "529",
        "533",
        "544",
        "566",
        "577",
        "588",
        "710",
        "900",
    }
)
VOIP_PATTERNS = (
    "googlevoice",
    "twilio",
    "bandwidth",
    "textnow",
    "textfree",
    "vonage",
    "nexmo",
    "plivo",
    "telnyx",
    "signalwire",
    "openphone",
    "grasshopper",
    "ringcentral",
    "dingtone",
    "hushed",
    "skype",
    "voip",
)
EMAIL_RE = re.compile(
    r"^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$",
    re.IGNORECASE,
)
BATCH_LIMIT = 100  # <= 200 combined items/call, strictly within importPool's 250 cap
FORBIDDEN_CLI_FLAGS = ("--token", "--dsn", "--password", "--from", "--to", "--body")


class SyncBridgeError(RuntimeError):
    """Configuration, validation, P11, or HTTP bridge error."""


class UnconfiguredTokenError(SyncBridgeError):
    """Admin token is not yet provisioned on this host."""


def mask_phone(raw: str | None) -> str:
    if not raw:
        return ""
    digits = "".join(ch for ch in str(raw) if ch.isdigit())
    if len(digits) >= 4:
        return f"+1 ***-***-{digits[-4:]}"
    return "***"


def mask_email(raw: str | None) -> str:
    if not raw or "@" not in raw:
        return "***"
    local, domain = raw.rsplit("@", 1)
    if len(local) <= 2:
        return f"{local[:1]}***@{domain}"
    return f"{local[:2]}***{local[-1:]}@{domain}"


def redact_error_text(raw: str) -> str:
    if not raw:
        return ""
    scrubbed = re.sub(
        r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9-]+\.)+[a-z]{2,63}",
        lambda m: mask_email(m.group(0)),
        raw,
        flags=re.IGNORECASE,
    )
    scrubbed = re.sub(
        r"(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b",
        lambda m: mask_phone(m.group(0)),
        scrubbed,
    )
    scrubbed = re.sub(r"\b\d{6,22}\b", "[redacted]", scrubbed)
    return scrubbed[:280]


def _load_squad_c_module(module_name: str, filename: str) -> Any | None:
    here = Path(__file__).resolve()
    candidates = [
        here.parent.parent / "artifacts" / "squad-c" / filename,
        Path("/home/mikeshattuck/phone-farm/work/artifacts/squad-c") / filename,
    ]
    for candidate in candidates:
        if candidate.is_file():
            existing = sys.modules.get(module_name)
            if existing is not None:
                return existing
            spec = importlib.util.spec_from_file_location(module_name, candidate)
            if spec and spec.loader:
                mod = importlib.util.module_from_spec(spec)
                sys.modules[module_name] = mod
                spec.loader.exec_module(mod)
                return mod
    return None


def _date_to_epoch_ms(d: date) -> int:
    return int(datetime.combine(d, time(12, 0), tzinfo=timezone.utc).timestamp() * 1000)


def normalize_nanp_mobile(raw: str, carrier: str = "") -> str:
    """Validate NANP mobile line + carrier against Prohibition P11."""
    carrier_clean = (carrier or "").strip()
    alnum_carrier = "".join(ch for ch in carrier_clean.casefold() if ch.isalnum())
    if any(pat in alnum_carrier for pat in VOIP_PATTERNS):
        raise SyncBridgeError(
            f"VOIP carrier refused (P11): {carrier_clean!r} is not a physical/eUICC SIM"
        )

    sms_gw = _load_squad_c_module("sim_sms_gateway", "sms-gateway.py")
    if sms_gw is not None and hasattr(sms_gw, "validate_line"):
        try:
            verdict = sms_gw.validate_line(raw, carrier=carrier_clean)
            area = verdict.number[2:5]
            if area in NON_GEO_NPAS:
                raise SyncBridgeError(f"{mask_phone(verdict.number)}: non-geographic NPA refused")
            return str(verdict.number)
        except SyncBridgeError:
            raise
        except Exception as exc:
            raise SyncBridgeError(redact_error_text(str(exc))) from exc

    if not isinstance(raw, str) or not raw.strip():
        raise SyncBridgeError("Phone number is required")
    digits = "".join(ch for ch in raw if ch.isdigit())
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    if len(digits) != 10:
        raise SyncBridgeError(f"{mask_phone(raw)}: expected 10-digit NANP mobile number")
    area, exchange, line = digits[:3], digits[3:6], digits[6:]
    if area[0] in "01" or exchange[0] in "01":
        raise SyncBridgeError(f"{mask_phone(raw)}: invalid NANP area/exchange")
    if exchange[1:] == "11":
        raise SyncBridgeError(f"{mask_phone(raw)}: N11 service code is not a SIM line")
    if area in TOLL_FREE_NPAS or area in NON_GEO_NPAS:
        raise SyncBridgeError(f"{mask_phone(raw)}: toll-free / non-geographic NPA refused (P11)")
    if exchange == "555" and 100 <= int(line) <= 199:
        raise SyncBridgeError("555-01xx numbers are reserved for fiction, not a real SIM")
    if int(line) == 0:
        raise SyncBridgeError("Line 0000 is not assignable")
    return f"+1{digits}"


def validate_sms_text(text: str) -> str:
    sms_gw = _load_squad_c_module("sim_sms_gateway", "sms-gateway.py")
    if sms_gw is not None and hasattr(sms_gw, "validate_text"):
        try:
            sms_gw.validate_text(text)
            return text.strip()
        except Exception as exc:
            raise SyncBridgeError(redact_error_text(str(exc))) from exc

    if not isinstance(text, str) or not text.strip():
        raise SyncBridgeError("SMS body cannot be empty")
    cleaned = text.strip()
    if len(cleaned) > 459:
        raise SyncBridgeError("SMS body exceeds 3-segment farm cap (459 chars)")
    for ch in cleaned:
        if ch in ("\n", "\t"):
            continue
        if ord(ch) < 32 or ord(ch) == 127:
            raise SyncBridgeError("SMS body contains control characters")
    return cleaned


def validate_base_url(raw_url: str) -> str:
    parsed = urllib.parse.urlparse(raw_url.strip())
    if parsed.scheme not in ("https", "http") or not parsed.hostname:
        raise SyncBridgeError("Invalid base URL")
    host = parsed.hostname.lower()
    if parsed.scheme == "http" and host not in ("127.0.0.1", "localhost", "::1"):
        raise SyncBridgeError(
            f"Refusing insecure http:// to non-loopback host {host!r}; use https://"
        )
    return raw_url.strip().rstrip("/")


def _assert_secret_file_0600(path: Path, label: str = "Secret file") -> None:
    mode = path.stat().st_mode & 0o077
    if mode != 0:
        raise SyncBridgeError(
            f"{label} {path} must have 0600 permissions (got 0o{mode:03o} group/other)"
        )


def _assert_token_file_0600(path: Path) -> None:
    _assert_secret_file_0600(path, "Token file")


def _resolve_default_token_file(environ: Mapping[str, str] | None = None) -> Path:
    if environ is not None and environ.get("HOME"):
        return Path(str(environ["HOME"])) / ".aitown-admin-token"
    return Path("~/.aitown-admin-token").expanduser()


def load_admin_token(
    token_file: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> str:
    env = os.environ if environ is None else environ
    if token_file:
        path = Path(token_file).expanduser()
        if not path.is_file():
            raise UnconfiguredTokenError(f"Token file not found: {path}")
        _assert_token_file_0600(path)
        tok = path.read_text(encoding="utf-8").strip()
        if tok:
            return tok
        raise UnconfiguredTokenError(f"Token file is empty: {path}")
    for env_key in ("AITOWN_ADMIN_TOKEN", "ADMIN_TOKEN"):
        val = str(env.get(env_key, "")).strip()
        if val:
            return val
    default_file = _resolve_default_token_file(environ)
    if default_file.is_file():
        _assert_token_file_0600(default_file)
        tok = default_file.read_text(encoding="utf-8").strip()
        if tok:
            return tok
    raise UnconfiguredTokenError(
        "Missing admin token: set AITOWN_ADMIN_TOKEN or create ~/.aitown-admin-token"
    )


def load_dsn(dsn_file: str | None = None, environ: Mapping[str, str] | None = None) -> str | None:
    env = os.environ if environ is None else environ
    if dsn_file:
        path = Path(dsn_file).expanduser()
        if not path.is_file():
            raise SyncBridgeError(f"DSN file not found: {path}")
        _assert_secret_file_0600(path, "DSN file")
        val = path.read_text(encoding="utf-8").strip()
        if val:
            return val
    env_dsn = str(env.get("DATABASE_URL", "")).strip()
    return env_dsn or None


def parse_channels_spec(raw_spec: str) -> list[int]:
    if not raw_spec or not raw_spec.strip():
        raise SyncBridgeError("Channel specification cannot be empty")
    channels: set[int] = set()
    for part in raw_spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            lo_s, hi_s = token.split("-", 1)
            if not lo_s.strip().isdigit() or not hi_s.strip().isdigit():
                raise SyncBridgeError(f"Invalid channel range {token!r}")
            lo, hi = int(lo_s.strip()), int(hi_s.strip())
            if lo < 1 or hi < lo or hi > 10_000:
                raise SyncBridgeError(f"Out-of-bounds channel range {token!r}")
            channels.update(range(lo, hi + 1))
        else:
            if not token.isdigit():
                raise SyncBridgeError(f"Invalid channel number {token!r}")
            ch = int(token)
            if ch < 1 or ch > 10_000:
                raise SyncBridgeError(f"Out-of-bounds channel number {ch}")
            channels.add(ch)
    if not channels:
        raise SyncBridgeError("No valid channels parsed from specification")
    return sorted(channels)


class AitownAdminClient:
    """Minimal stdlib HTTPS client for `aitown.tv/admin-api/*`."""

    def __init__(self, base_url: str, token: str, timeout: float = 25.0) -> None:
        self.base_url = validate_base_url(base_url)
        if not token or not token.strip():
            raise SyncBridgeError("Admin token is empty")
        self._token = token.strip()
        self.timeout = timeout

    def _format_http_error(
        self, method: str, rel: str, err: urllib.error.HTTPError
    ) -> SyncBridgeError:
        try:
            body_txt = err.read().decode("utf-8", errors="replace")
            parsed = json.loads(body_txt)
            detail = redact_error_text(str(parsed.get("error") or body_txt[:200]))
        except Exception:
            detail = f"HTTP {err.code}"
        return SyncBridgeError(f"{method} {rel} failed ({err.code}): {detail}")

    def request(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        payload: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        rel = path if path.startswith("/") else f"/{path}"
        url = f"{self.base_url}{rel}"
        if params:
            clean_q = {k: str(v) for k, v in params.items() if v is not None}
            if clean_q:
                url = f"{url}?{urllib.parse.urlencode(clean_q)}"
        data = None
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
            "User-Agent": "phone-farm-aitown-sync/1.2",
        }
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"

        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as err:
            raise self._format_http_error(method, rel, err) from err
        except urllib.error.URLError as err:
            raise SyncBridgeError(
                f"{method} {rel} network error: {redact_error_text(str(err.reason))}"
            ) from err

    def request_bytes(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
    ) -> bytes:
        rel = path if path.startswith("/") else f"/{path}"
        url = f"{self.base_url}{rel}"
        if params:
            clean_q = {k: str(v) for k, v in params.items() if v is not None}
            if clean_q:
                url = f"{url}?{urllib.parse.urlencode(clean_q)}"
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "*/*",
            "User-Agent": "phone-farm-aitown-sync/1.2",
        }
        req = urllib.request.Request(url, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as err:
            raise self._format_http_error(method, rel, err) from err
        except urllib.error.URLError as err:
            raise SyncBridgeError(
                f"{method} {rel} network error: {redact_error_text(str(err.reason))}"
            ) from err

    def request_text(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
    ) -> str:
        return self.request_bytes(method, path, params=params).decode("utf-8")


def _load_sim_ledger_object(path: Path) -> tuple[Any | None, list[Mapping[str, Any]]]:
    if not path.is_file():
        raise SyncBridgeError(f"SIM ledger file not found: {path}")
    raw = json.loads(path.read_text(encoding="utf-8"))
    rows = raw.get("sims", raw.get("esims", raw)) if isinstance(raw, dict) else raw
    if not isinstance(rows, list):
        raise SyncBridgeError("SIM ledger JSON must be a list or contain a 'sims'/'esims' list")

    mapping_rows = [r for r in rows if isinstance(r, Mapping)]
    sim_bank = _load_squad_c_module("sim_bank", "sim-bank.py")
    full_ledger_keys = {"sim_id", "person_id", "activated_on", "last_top_up_on", "last_activity_on"}
    if (
        sim_bank is not None
        and len(mapping_rows) >= getattr(sim_bank, "SIM_COUNT", 3)
        and all(full_ledger_keys.issubset(r.keys()) for r in mapping_rows)
    ):
        try:
            sims = [sim_bank.Sim.from_wire(r) for r in mapping_rows]
            ledger = sim_bank.SimLedger(sims)
            return ledger, mapping_rows
        except Exception as exc:
            raise SyncBridgeError(redact_error_text(str(exc))) from exc
    return None, mapping_rows


def load_sims_from_ledger_file(path: Path) -> list[dict[str, Any]]:
    ledger_obj, rows = _load_sim_ledger_object(path)
    sim_bank = _load_squad_c_module("sim_bank", "sim-bank.py")
    by_sim_id: dict[str, Any] = {}
    if ledger_obj is not None and hasattr(ledger_obj, "sims"):
        for s in ledger_obj.sims:
            by_sim_id[s.sim_id] = s
    elif sim_bank is not None:
        full_keys = {"sim_id", "person_id", "activated_on", "last_top_up_on", "last_activity_on"}
        for r in rows:
            if full_keys.issubset(r.keys()):
                try:
                    s_obj = sim_bank.Sim.from_wire(r)
                    by_sim_id[s_obj.sim_id] = s_obj
                except Exception as exc:
                    raise SyncBridgeError(redact_error_text(str(exc))) from exc

    out: list[dict[str, Any]] = []
    seen_numbers: set[str] = set()
    for item in rows:
        status_raw = str(item.get("status", "active")).strip().lower()
        if status_raw == "retired":
            continue
        carrier = str(item.get("carrier", "")).strip()
        if not carrier:
            raise SyncBridgeError("SIM row missing carrier")
        raw_num = str(item.get("phoneNumber") or item.get("number") or "").strip()
        norm_num = normalize_nanp_mobile(raw_num, carrier=carrier)
        if norm_num in seen_numbers:
            raise SyncBridgeError(f"Duplicate SIM phone in ledger: {mask_phone(norm_num)}")
        seen_numbers.add(norm_num)

        entry: dict[str, Any] = {
            "carrier": carrier,
            "phoneNumber": norm_num,
        }
        sim_obj = by_sim_id.get(str(item.get("sim_id", "")))
        if sim_obj is not None:
            entry["activatedAt"] = _date_to_epoch_ms(sim_obj.activated_on)
            entry["lastActivityAt"] = _date_to_epoch_ms(sim_obj.last_activity_on)
            entry["nextRefillAt"] = _date_to_epoch_ms(sim_obj.next_top_up_on)
        else:
            for src_key, dst_key in (
                ("activated_on", "activatedAt"),
                ("last_activity_on", "lastActivityAt"),
                ("next_top_up_on", "nextRefillAt"),
            ):
                if item.get(src_key):
                    entry[dst_key] = _date_to_epoch_ms(date.fromisoformat(str(item[src_key])))

        if item.get("iccid"):
            entry["iccid"] = str(item["iccid"]).strip()
        if item.get("lpaUri") or item.get("lpa_uri"):
            entry["lpaUri"] = str(item.get("lpaUri") or item.get("lpa_uri")).strip()
        if item.get("smdpAddress") or item.get("smdp_address"):
            entry["smdpAddress"] = str(item.get("smdpAddress") or item.get("smdp_address")).strip()
        if item.get("matchingId") or item.get("matching_id"):
            entry["matchingId"] = str(item.get("matchingId") or item.get("matching_id")).strip()
        dev_id = item.get("deviceId") or item.get("device_id")
        if dev_id:
            entry["deviceId"] = str(dev_id).strip()
        plan = item.get("planName") or item.get("plan")
        if plan:
            entry["planName"] = str(plan).strip()
        refill = item.get("refillIntervalDays") or item.get("top_up_interval_days")
        if refill is not None:
            entry["refillIntervalDays"] = int(refill)
        ch_num = item.get("channelNumber") or item.get("channel_number")
        if ch_num is not None:
            entry["channelNumber"] = int(ch_num)
            entry["status"] = "active"
        if item.get("notes"):
            entry["notes"] = str(item["notes"]).strip()[:240]
        out.append(entry)
    return out


def _normalize_account_row(row: Mapping[str, Any]) -> dict[str, Any] | None:
    status_in = str(row.get("status") or row.get("warmupStatus") or "active").strip().lower()
    if status_in in ("dead", "retired"):
        return None
    warmup_map = {
        "warmup": "warming",
        "warming": "warming",
        "active": "active",
        "challenged": "challenged",
        "suspended": "suspended",
        "unassigned": "unassigned",
    }
    warmup_status = warmup_map.get(status_in, "active")

    raw_email = str(row.get("email") or row.get("handle") or "").strip().lower()
    if "@" not in raw_email and raw_email:
        raw_email = f"{raw_email}@gmail.com"
    if not raw_email or not EMAIL_RE.match(raw_email):
        raise SyncBridgeError(f"Invalid account email in row: {mask_email(raw_email)}")

    detail = row.get("detail") if isinstance(row.get("detail"), Mapping) else {}
    dev_profile = (
        row.get("device_profile") if isinstance(row.get("device_profile"), Mapping) else {}
    )

    entry: dict[str, Any] = {
        "email": raw_email,
        "warmupStatus": warmup_status,
        "challengeCount": int(row.get("challenge_count") or row.get("challengeCount") or 0),
    }

    if row.get("password"):
        entry["password"] = str(row["password"])
    app_pw = row.get("appPassword") or row.get("app_password") or detail.get("app_password")
    if app_pw:
        entry["appPassword"] = str(app_pw)
    totp = row.get("totpSecret") or row.get("totp_seed")
    if totp:
        entry["totpSecret"] = str(totp)
    rec_email = row.get("recoveryEmail") or row.get("recovery_email")
    if rec_email:
        entry["recoveryEmail"] = str(rec_email).strip().lower()
    rec_phone = row.get("recoveryPhone") or row.get("recovery_phone")
    if rec_phone:
        entry["recoveryPhone"] = normalize_nanp_mobile(str(rec_phone))

    proxy_ep = row.get("proxyEndpoint")
    if not proxy_ep and row.get("proxy_host") and row.get("proxy_port"):
        scheme = str(detail.get("proxy_scheme") or "socks5")
        proxy_ep = f"{scheme}://{row['proxy_host']}:{row['proxy_port']}"
    if proxy_ep:
        entry["proxyEndpoint"] = str(proxy_ep)

    dev_id = (
        row.get("deviceId")
        or row.get("device_id")
        or dev_profile.get("serial")
        or dev_profile.get("device_id")
    )
    if dev_id:
        entry["deviceId"] = str(dev_id)

    ch_num = row.get("channelNumber") or row.get("channel_number") or detail.get("channel_number")
    if ch_num is not None:
        entry["channelNumber"] = int(ch_num)
    elif warmup_status != "challenged":
        entry["warmupStatus"] = "unassigned"

    return entry


def load_accounts_from_json(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        raise SyncBridgeError(f"Accounts JSON file not found: {path}")
    _assert_secret_file_0600(path, "Accounts JSON file")
    raw = json.loads(path.read_text(encoding="utf-8"))
    rows = raw.get("accounts", raw.get("gmails", raw)) if isinstance(raw, dict) else raw
    if not isinstance(rows, list):
        raise SyncBridgeError("Accounts JSON must be a list or contain 'accounts'/'gmails'")
    out: list[dict[str, Any]] = []
    for item in rows:
        if not isinstance(item, Mapping):
            continue
        norm = _normalize_account_row(item)
        if norm is not None:
            out.append(norm)
    return out


def load_accounts_from_postgres(dsn: str) -> tuple[list[dict[str, Any]], dict[str, int]]:
    try:
        import psycopg  # type: ignore
    except ImportError as exc:
        raise SyncBridgeError("psycopg is required to read phone-farm Postgres directly") from exc

    query = """
        SELECT
            a.id,
            a.handle,
            a.password,
            a.totp_seed,
            a.recovery_email,
            a.recovery_phone,
            a.device_profile,
            a.proxy_host,
            a.proxy_port,
            a.status,
            a.challenge_count,
            a.detail,
            p.email AS person_email
        FROM accounts a
        LEFT JOIN persons p ON p.id = a.persona_id
        ORDER BY a.id ASC
    """
    accounts_out: list[dict[str, Any]] = []
    stats = {"accountsTotal": 0, "devicesOnline": 0, "devicesTotal": 0}
    with psycopg.connect(dsn) as conn:
        with conn.cursor() as cur:
            cur.execute(query)
            cols = [desc[0] for desc in cur.description]
            for tup in cur.fetchall():
                stats["accountsTotal"] += 1
                row = dict(zip(cols, tup))
                candidate_email = row.get("person_email") or row.get("handle") or ""
                if "@" not in str(candidate_email):
                    candidate_email = f"{candidate_email}@gmail.com"
                row["email"] = candidate_email
                norm = _normalize_account_row(row)
                if norm is not None:
                    accounts_out.append(norm)

            cur.execute("SELECT status, COUNT(*) FROM device_fleet GROUP BY status")
            for st_name, cnt in cur.fetchall():
                c_int = int(cnt)
                stats["devicesTotal"] += c_int
                if str(st_name) in ("ready", "online", "active", "busy"):
                    stats["devicesOnline"] += c_int
    return accounts_out, stats


def cmd_status(
    client: AitownAdminClient,
    *,
    dsn: str | None = None,
    sim_ledger_path: str | None = None,
) -> dict[str, Any]:
    overview = client.request("GET", "/admin-api/overview")
    outbox = client.request("GET", "/admin-api/comms/sms-outbox", params={"limit": 50})
    report: dict[str, Any] = {
        "ok": True,
        "baseUrl": client.base_url,
        "aitown": {
            "totalCharacters": overview.get("totalCharacters", 0),
            "fullyConnected": overview.get("fullyConnected", 0),
            "esimConnected": overview.get("esimConnected", 0),
            "gmailConnected": overview.get("gmailConnected", 0),
            "locationHistoryConnected": overview.get("locationHistoryConnected", 0),
            "calendarConnected": overview.get("calendarConnected", 0),
            "pendingRepliesCount": overview.get("pendingRepliesCount", 0),
            "esimPoolUnassigned": overview.get("esimPoolUnassigned", 0),
            "gmailPoolUnassigned": overview.get("gmailPoolUnassigned", 0),
            "challengedGmails": overview.get("challengedGmails", 0),
            "recycleRiskEsims": overview.get("recycleRiskEsims", 0),
        },
        "smsOutboxQueued": int(outbox.get("count", 0)),
    }
    if sim_ledger_path:
        ledger_obj, _ = _load_sim_ledger_object(Path(sim_ledger_path))
        sims = load_sims_from_ledger_file(Path(sim_ledger_path))
        alarms_count = len(ledger_obj.alarms(date.today())) if ledger_obj is not None else 0
        report["simLedger"] = {
            "validSims": len(sims),
            "alarms": alarms_count,
            "maskedPhones": [mask_phone(s["phoneNumber"]) for s in sims[:10]],
        }
    if dsn:
        accounts, db_stats = load_accounts_from_postgres(dsn)
        report["phoneFarmDb"] = {
            **db_stats,
            "syncableGmails": len(accounts),
        }
    return report


def cmd_sync_identities(
    client: AitownAdminClient,
    *,
    sim_ledger_path: str | None = None,
    accounts_json_path: str | None = None,
    dsn: str | None = None,
    apply: bool = False,
) -> dict[str, Any]:
    esims: list[dict[str, Any]] = []
    gmails: list[dict[str, Any]] = []

    if sim_ledger_path:
        esims.extend(load_sims_from_ledger_file(Path(sim_ledger_path)))
    if accounts_json_path:
        gmails.extend(load_accounts_from_json(Path(accounts_json_path)))
    if dsn:
        db_gmails, _ = load_accounts_from_postgres(dsn)
        gmails.extend(db_gmails)

    summary: dict[str, Any] = {
        "ok": True,
        "applied": bool(apply),
        "esimsPrepared": len(esims),
        "gmailsPrepared": len(gmails),
        "previewEsims": [
            {
                "carrier": e["carrier"],
                "maskedPhone": mask_phone(e["phoneNumber"]),
                "channelNumber": e.get("channelNumber"),
                "deviceId": e.get("deviceId"),
            }
            for e in esims[:10]
        ],
        "previewGmails": [
            {
                "maskedEmail": mask_email(g["email"]),
                "warmupStatus": g["warmupStatus"],
                "channelNumber": g.get("channelNumber"),
                "hasTotp": bool(g.get("totpSecret")),
            }
            for g in gmails[:10]
        ],
        "esimsImported": 0,
        "gmailsImported": 0,
        "boundCharacters": 0,
    }

    if not apply or (not esims and not gmails):
        return summary

    max_len = max(len(esims), len(gmails))
    for offset in range(0, max_len, BATCH_LIMIT):
        batch_payload: dict[str, Any] = {}
        e_slice = esims[offset : offset + BATCH_LIMIT]
        g_slice = gmails[offset : offset + BATCH_LIMIT]
        if e_slice:
            batch_payload["esims"] = e_slice
        if g_slice:
            batch_payload["gmails"] = g_slice
        res = client.request("POST", "/admin-api/pool/import", payload=batch_payload)
        summary["esimsImported"] += int(res.get("esimsImported", 0))
        summary["gmailsImported"] += int(res.get("gmailsImported", 0))
        summary["boundCharacters"] += int(res.get("boundCharacters", 0))

    return summary


def _build_sms_gateway(
    sim_ledger_path: str | None,
    gammu_bin: str,
    gammurc_dir: Path,
) -> Any | None:
    if not sim_ledger_path:
        return None
    sms_gw_mod = _load_squad_c_module("sim_sms_gateway", "sms-gateway.py")
    ledger_obj, _ = _load_sim_ledger_object(Path(sim_ledger_path))
    if sms_gw_mod is None or ledger_obj is None:
        return None
    modems = []
    for sim in ledger_obj.sims:
        rc = gammurc_dir / f"gammurc-{sim.device_id}.rc"
        port = os.environ.get(
            f"PF_MODEM_{sim.device_id.upper().replace('-', '_')}_PORT",
            str(rc),
        )
        modems.append(sms_gw_mod.Modem(device_id=sim.device_id, port=port))
    return sms_gw_mod.SmsGateway(
        ledger=ledger_obj,
        modems=modems,
        gammu=gammu_bin,
        config_dir=gammurc_dir,
    )


def _dispatch_via_gateway_or_gammu(
    gateway: Any | None,
    gammu_bin: str,
    gammurc_dir: Path,
    device_id: str,
    to_phone: str,
    body: str,
) -> tuple[bool, str]:
    if gateway is not None:
        entry = gateway.send(device_id, to_phone, body)
        return entry.status == "sent", f"sms-gw-seq-{entry.seq}"
    rc_path = gammurc_dir / f"gammurc-{device_id}.rc"
    if not rc_path.is_file():
        return False, f"Modem config missing: {rc_path}"
    argv = [gammu_bin, "-c", str(rc_path), "sendsms", "TEXT", to_phone, "-text", body]
    proc = subprocess.run(argv, capture_output=True, text=True, timeout=90.0, check=False)
    if proc.returncode != 0:
        err_msg = redact_error_text((proc.stderr or proc.stdout or f"rc={proc.returncode}").strip())
        return False, err_msg
    return True, f"gammu-{device_id}-ok"


def cmd_pump_sms(
    client: AitownAdminClient,
    *,
    device_id: str | None = None,
    limit: int = 20,
    live: bool = False,
    sim_ledger_path: str | None = None,
    gammu_bin: str = "gammu",
    gammurc_dir: str = "secrets",
    sender_fn: Any | None = None,
) -> dict[str, Any]:
    effective_live = bool(live) or os.environ.get("PF_AITOWN_SMS_LIVE", "").strip() == "1"
    if not effective_live:
        outbox = client.request(
            "GET",
            "/admin-api/comms/sms-outbox",
            params={"deviceId": device_id, "limit": limit, "secrets": 1},
        )
        items = outbox.get("items", [])
        ready = 0
        invalid = 0
        preview = []
        for item in items:
            try:
                normalize_nanp_mobile(str(item.get("toPhone", "")))
                validate_sms_text(str(item.get("body", "")))
                ready += 1
                verdict = "ready"
            except SyncBridgeError as exc:
                invalid += 1
                verdict = f"rejected: {redact_error_text(str(exc))}"
            preview.append(
                {
                    "commId": item.get("commId"),
                    "channelNumber": item.get("channelNumber"),
                    "deviceId": item.get("deviceId"),
                    "maskedTo": item.get("maskedToPhone") or mask_phone(item.get("toPhone")),
                    "verdict": verdict,
                }
            )
        return {
            "ok": True,
            "live": False,
            "queuedCount": len(items),
            "readyCount": ready,
            "invalidCount": invalid,
            "items": preview,
        }

    rc_dir = Path(gammurc_dir)
    gateway = (
        _build_sms_gateway(sim_ledger_path, gammu_bin, rc_dir) if sender_fn is None else None
    )
    claimed = client.request(
        "POST",
        "/admin-api/comms/sms-claim",
        payload={"deviceId": device_id, "limit": limit},
    )
    items = claimed.get("items", [])
    sent_count = 0
    failed_count = 0
    results = []

    for item in items:
        comm_id = str(item["commId"])
        dev = str(item.get("deviceId") or device_id or "phone-1")
        raw_to = str(item.get("toPhone") or "")
        body = str(item.get("body") or "")

        try:
            norm_to = normalize_nanp_mobile(raw_to)
            clean_body = validate_sms_text(body)
            if sender_fn is not None:
                ok, detail = sender_fn(dev, norm_to, clean_body)
            else:
                ok, detail = _dispatch_via_gateway_or_gammu(
                    gateway, gammu_bin, rc_dir, dev, norm_to, clean_body
                )
        except Exception as exc:
            ok = False
            detail = redact_error_text(str(exc))

        ack_payload: dict[str, Any] = {
            "commId": comm_id,
            "status": "sent" if ok else "failed",
            "deviceId": dev,
        }
        if ok:
            ack_payload["externalId"] = detail
            sent_count += 1
        else:
            ack_payload["error"] = detail
            failed_count += 1
        client.request("POST", "/admin-api/comms/sms-ack", payload=ack_payload)

        results.append(
            {
                "commId": comm_id,
                "deviceId": dev,
                "maskedTo": mask_phone(raw_to),
                "status": "sent" if ok else "failed",
            }
        )

    return {
        "ok": True,
        "live": True,
        "claimedCount": len(items),
        "sentCount": sent_count,
        "failedCount": failed_count,
        "results": results,
    }


def cmd_sms_recover(
    client: AitownAdminClient,
    *,
    stale_after_ms: int = 300_000,
    max_attempts: int = 3,
) -> dict[str, Any]:
    res = client.request(
        "POST",
        "/admin-api/comms/sms-recover",
        payload={
            "staleAfterMs": int(stale_after_ms),
            "maxAttempts": int(max_attempts),
        },
    )
    sms_requeued = int(
        res.get("smsRequeued", res.get("requeuedCount", res.get("requeued", 0)))
    )
    sms_failed = int(res.get("smsFailed", 0))
    gmail_retried = int(
        res.get("gmailRetried", res.get("retriedEmailCount", res.get("retriedEmails", 0)))
    )
    gmail_failed = int(res.get("gmailFailed", 0))
    failed_total = int(
        res.get("failedCount", res.get("failed", sms_failed + gmail_failed))
    )
    scanned_total = int(
        res.get(
            "scannedCount",
            res.get("scanned", sms_requeued + sms_failed + gmail_retried + gmail_failed),
        )
    )
    return {
        "ok": True,
        "requeuedCount": sms_requeued,
        "failedCount": failed_total,
        "retriedEmailCount": gmail_retried,
        "scannedCount": scanned_total,
        "smsRequeued": sms_requeued,
        "smsFailed": sms_failed,
        "gmailRetried": gmail_retried,
        "gmailFailed": gmail_failed,
    }


def extract_gammu_inbound_env(environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    env = os.environ if environ is None else environ
    decoded_1 = str(env.get("DECODED_1_TEXT") or "")
    if decoded_1.strip():
        body = decoded_1
    else:
        raw_parts = str(env.get("SMS_MESSAGES") or "").strip()
        if raw_parts:
            try:
                part_count = max(1, min(int(raw_parts), 32))
            except ValueError as exc:
                raise SyncBridgeError(f"Invalid SMS_MESSAGES count: {raw_parts!r}") from exc
        else:
            part_count = 1
        body = "".join(str(env.get(f"SMS_{i}_TEXT") or "") for i in range(1, part_count + 1))

    device_id = str(env.get("PHONE_ID") or env.get("PF_MODEM_DEVICE_ID") or "").strip() or None
    return {
        "fromPhone": str(env.get("SMS_1_NUMBER") or ""),
        "toPhone": env.get("PF_INBOUND_TO_PHONE") or None,
        "body": body,
        "externalId": env.get("SMS_1_REFERENCE") or None,
        "deviceId": device_id,
    }


def cmd_push_inbound(
    client: AitownAdminClient,
    *,
    from_phone: str,
    body: str,
    to_phone: str | None = None,
    channel_number: int | None = None,
    external_id: str | None = None,
    device_id: str | None = None,
) -> dict[str, Any]:
    clean_from = normalize_nanp_mobile(from_phone)
    clean_to = normalize_nanp_mobile(to_phone) if to_phone else None

    payload: dict[str, Any] = {
        "channel": "sms",
        "fromAddress": clean_from,
        "body": validate_sms_text(body),
    }
    if clean_to:
        payload["toAddress"] = clean_to
    if channel_number is not None:
        payload["channelNumber"] = int(channel_number)
    if external_id:
        payload["externalId"] = external_id.strip()
    if device_id and str(device_id).strip():
        payload["deviceId"] = str(device_id).strip()

    res = client.request("POST", "/admin-api/comms/inbound", payload=payload)
    comm = res.get("comm") or {}
    return {
        "ok": True,
        "deduplicated": bool(res.get("deduplicated")),
        "channelNumber": comm.get("channelNumber"),
        "characterName": comm.get("characterName"),
        "status": comm.get("status"),
    }


# Law L6: Every Carolinas resident stays inside its assigned metro bounding box
# (lat_min, lat_max, lon_min, lon_max). Pilot metro `charleston` aligns with `chs-01`.
CAROLINAS_HUB_BBOXES: dict[str, tuple[float, float, float, float]] = {
    "asheville": (35.40, 35.78, -82.75, -82.35),
    "ballantyne": (34.90, 35.25, -81.05, -80.65),
    "beaufort": (32.25, 32.62, -80.88, -80.45),
    "bluffton": (32.08, 32.42, -81.06, -80.66),
    "charleston": (32.60, 33.10, -80.35, -79.60),
    "charlotte": (34.90, 35.42, -81.08, -80.62),
    "dilworth": (35.05, 35.40, -81.05, -80.65),
    "columbia": (33.82, 34.20, -81.25, -80.82),
    "fort-mill": (34.85, 35.18, -81.12, -80.76),
    "greenville": (34.68, 35.04, -82.60, -82.20),
    "lake-norman": (35.30, 35.65, -81.08, -80.70),
    "monroe": (34.80, 35.16, -80.75, -80.35),
    "mount-pleasant": (32.60, 33.10, -80.35, -79.60),
    "raleigh": (35.62, 35.98, -78.85, -78.45),
    "spartanburg": (34.78, 35.14, -82.12, -81.74),
    "summerville": (32.60, 33.15, -80.35, -79.60),
    "weddington": (34.86, 35.20, -80.95, -80.58),
}


def validate_hub_metro_bbox(hub_slug: str | None, lat: float, lng: float) -> None:
    if not hub_slug:
        return
    bounds = CAROLINAS_HUB_BBOXES.get(hub_slug.strip().lower())
    if bounds is None:
        return
    lat_min, lat_max, lon_min, lon_max = bounds
    if not (lat_min <= lat <= lat_max and lon_min <= lng <= lon_max):
        raise SyncBridgeError(
            f"OutsideMetro (L6): ({lat:.5f}, {lng:.5f}) leaves {hub_slug} bbox {bounds}"
        )


def _validate_gps_pair(
    lat: float, lng: float, hub_slug: str | None = None
) -> tuple[float, float]:
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lng <= 180.0):
        raise SyncBridgeError(f"Out-of-range GPS coordinate ({lat}, {lng})")
    if abs(lat) < 1e-5 and abs(lng) < 1e-5:
        raise SyncBridgeError("Refusing (0, 0) Null Island coordinate")
    validate_hub_metro_bbox(hub_slug, lat, lng)
    return round(lat, 6), round(lng, 6)


def _render_aosp_mock_replay_script(
    channel_number: int,
    character_name: str,
    fixes: Sequence[Mapping[str, Any]],
    serial_env: str = "PF_SERIAL_PHONE_1",
    pace_sec: float = 0.0,
) -> str:
    if not re.match(r"^[A-Z0-9_]{3,64}$", serial_env):
        raise SyncBridgeError("serial_env must be an uppercase env var identifier")
    if float(pace_sec) < 0 or float(pace_sec) > 3600:
        raise SyncBridgeError("pace_sec must be between 0 and 3600 seconds")
    pace_clean = (
        str(int(pace_sec))
        if float(pace_sec).is_integer()
        else f"{round(float(pace_sec), 3):g}"
    )
    lines = [
        "#!/usr/bin/env bash",
        f"# AI Town CH {channel_number:04d} ({character_name}) -> Android Google Location History replay",
        "set -euo pipefail",
        f': "${{{serial_env}:?set {serial_env} to the target Android ADB serial}}"',
        f'adb -s "${{{serial_env}}}" shell appops set --uid 2000 android:mock_location allow',
        f'adb -s "${{{serial_env}}}" shell cmd location providers add-test-provider gps --supportsSpeed --supportsBearing || true',
        f'adb -s "${{{serial_env}}}" shell cmd location providers set-test-provider-enabled gps true',
    ]
    for fx in fixes:
        lat, lng = _validate_gps_pair(float(fx["lat"]), float(fx["lng"]))
        acc = max(3.0, float(fx.get("accuracyM") or 5.0))
        ts = int(fx.get("timestampMs") or 0)
        line = (
            f'adb -s "${{{serial_env}}}" shell cmd location providers set-test-provider-location gps '
            f"--location {lat:.6f},{lng:.6f} --accuracy {acc:.1f}"
        )
        if ts > 0:
            line += f" --time {ts}"
        lines.append(line)
        if float(pace_sec) > 0:
            lines.append(f"sleep {pace_clean}")
    lines.append(
        f'echo "Replayed {len(fixes)} GPS fixes for CH {channel_number:04d} ({character_name})"'
    )
    return "\n".join(lines) + "\n"


def cmd_pull_gps_track(
    client: AitownAdminClient,
    *,
    channel_number: int,
    days: int = 7,
    fmt: str = "gpx",
    out_file: str | None = None,
    serial_env: str = "PF_SERIAL_PHONE_1",
    pace_sec: float = 0.0,
) -> dict[str, Any]:
    loc_data = client.request(
        "GET",
        "/admin-api/location-history",
        params={"ch": int(channel_number), "days": int(days)},
    )
    char_name = str(loc_data.get("characterName") or f"CH {channel_number}")
    hub_slug = str(loc_data.get("hubSlug") or "") or None
    live_fix = loc_data.get("liveFix") or {}
    if "lat" in live_fix and "lng" in live_fix:
        _validate_gps_pair(float(live_fix["lat"]), float(live_fix["lng"]), hub_slug=hub_slug)
    all_fixes = sorted(
        [
            *[
                fx
                for day_obj in (loc_data.get("days") or [])
                for fx in (day_obj.get("fixes") or [])
            ],
            *(loc_data.get("recordedFixes") or []),
        ],
        key=lambda item: int(item.get("timestampMs") or 0),
    )

    clean_fmt = fmt.strip().lower()
    if clean_fmt in ("timeline", "gpx"):
        rendered = client.request_text(
            "GET",
            "/admin-api/location-history/export",
            params={"ch": int(channel_number), "days": int(days), "format": clean_fmt},
        )
    elif clean_fmt == "android-replay":
        rendered = _render_aosp_mock_replay_script(
            int(channel_number),
            char_name,
            all_fixes,
            serial_env=serial_env,
            pace_sec=pace_sec,
        )
    else:
        raise SyncBridgeError("Unsupported format; expected timeline, gpx, or android-replay")

    if out_file:
        target = Path(out_file)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(rendered, encoding="utf-8")
        if clean_fmt == "android-replay":
            target.chmod(0o755)

    return {
        "ok": True,
        "channelNumber": int(channel_number),
        "characterName": char_name,
        "format": clean_fmt,
        "days": int(days),
        "fixCount": len(all_fixes),
        "paceSec": float(pace_sec),
        "liveGps": {
            "lat": live_fix.get("lat"),
            "lng": live_fix.get("lng"),
            "placeName": live_fix.get("placeName"),
        },
        "outFile": str(out_file) if out_file else None,
        "bytes": len(rendered.encode("utf-8")),
    }


def _load_gps_fixes_from_postgres(
    dsn: str, device_id: str | None, limit: int
) -> list[dict[str, Any]]:
    try:
        import psycopg  # type: ignore
    except ImportError as exc:
        raise SyncBridgeError("psycopg is required to read phone-farm gps_fix table") from exc

    sql = """
        SELECT
            device_id,
            route_id,
            t_ms,
            lat::float8,
            lon::float8,
            COALESCE(bearing_deg::float8, 0.0) AS bearing_deg,
            COALESCE(speed_mps::float8, 0.0) AS speed_mps,
            COALESCE(accuracy_m::float8, 5.0) AS accuracy_m,
            COALESCE(road, 'Road GPS Fix') AS road
        FROM gps_fix
        WHERE (%s::text IS NULL OR device_id = %s)
        ORDER BY t_ms DESC
        LIMIT %s
    """
    rows_out: list[dict[str, Any]] = []
    with psycopg.connect(dsn) as conn:
        with conn.cursor() as cur:
            cur.execute(sql, (device_id, device_id, int(limit)))
            for dev, route_id, t_ms, lat, lon, brg, spd, acc, road in cur.fetchall():
                c_lat, c_lon = _validate_gps_pair(float(lat), float(lon))
                rows_out.append(
                    {
                        "device_id": str(dev),
                        "route_id": str(route_id),
                        "t_ms": int(t_ms),
                        "lat": c_lat,
                        "lon": c_lon,
                        "bearing_deg": float(brg),
                        "speed_mps": float(spd),
                        "accuracy_m": float(acc),
                        "road": str(road),
                    }
                )
    rows_out.reverse()
    return rows_out


def cmd_push_gps_fixes(
    client: AitownAdminClient,
    *,
    channel_number: int,
    fixes_file: str | None = None,
    dsn: str | None = None,
    device_id: str | None = None,
    limit: int = 100,
    apply: bool = False,
) -> dict[str, Any]:
    if fixes_file:
        p = Path(fixes_file)
        if not p.is_file():
            raise SyncBridgeError(f"Fixes file not found: {p}")
        raw_payload = p.read_text(encoding="utf-8")
        if not raw_payload.strip():
            raise SyncBridgeError("Fixes file is empty")
        prepared_count = 1
        if not raw_payload.lstrip().startswith("<"):
            parsed = json.loads(raw_payload)
            arr = (
                parsed
                if isinstance(parsed, list)
                else parsed.get("fixes")
                or parsed.get("locations")
                or parsed.get("semanticSegments")
                or parsed.get("rawSignals")
                or []
            )
            prepared_count = len(arr)
            for item in arr:
                if not isinstance(item, Mapping):
                    continue
                if "lat" in item or "latitudeE7" in item:
                    lat = (
                        float(item["latitudeE7"]) / 1e7
                        if "latitudeE7" in item
                        else float(item["lat"])
                    )
                    lng = (
                        float(item["longitudeE7"]) / 1e7
                        if "longitudeE7" in item
                        else float(item.get("lng", item.get("lon", 0.0)))
                    )
                    _validate_gps_pair(lat, lng)
                elif isinstance(item.get("visit"), Mapping):
                    loc_str = (
                        item["visit"]
                        .get("topCandidate", {})
                        .get("placeLocation", {})
                        .get("latLng")
                    )
                    if isinstance(loc_str, str) and "," in loc_str:
                        la_s, ln_s = loc_str.replace("°", "").split(",", 1)
                        _validate_gps_pair(float(la_s.strip()), float(ln_s.strip()))
                elif isinstance(item.get("position"), Mapping):
                    pos = item["position"]
                    if "latitudeE7" in pos and "longitudeE7" in pos:
                        _validate_gps_pair(
                            float(pos["latitudeE7"]) / 1e7, float(pos["longitudeE7"]) / 1e7
                        )
    elif dsn:
        db_fixes = _load_gps_fixes_from_postgres(dsn, device_id=device_id, limit=limit)
        prepared_count = len(db_fixes)
        raw_payload = json.dumps(db_fixes)
    else:
        raise SyncBridgeError("Provide --fixes-file or DATABASE_URL / --dsn-file for push-gps-fixes")

    if not apply:
        return {
            "ok": True,
            "applied": False,
            "channelNumber": int(channel_number),
            "fixesPrepared": prepared_count,
        }

    res = client.request(
        "POST",
        "/admin-api/location-history/import",
        payload={
            "channelNumber": int(channel_number),
            "payload": raw_payload,
            "source": "phone_farm_gps",
            "deviceId": device_id,
        },
    )
    return {
        "ok": True,
        "applied": True,
        "channelNumber": res.get("channelNumber", int(channel_number)),
        "characterName": res.get("characterName"),
        "format": res.get("format"),
        "importedCount": int(res.get("importedCount", 0)),
        "latestFix": res.get("latestFix"),
    }


def _verify_jpeg_exif_bytes(raw: bytes) -> None:
    if len(raw) < 32 or raw[:2] != b"\xff\xd8" or raw[-2:] != b"\xff\xd9":
        raise SyncBridgeError("Invalid camera-roll JPEG framing (missing SOI/EOI)")
    if b"Exif\x00\x00" not in raw[:128]:
        raise SyncBridgeError("Camera-roll JPEG missing binary Exif APP1 header")


def cmd_pull_camera_roll(
    client: AitownAdminClient,
    *,
    channel_number: int,
    count: int = 5,
    out_dir: str,
    serial_env: str = "PF_SERIAL_PHONE_1",
) -> dict[str, Any]:
    if not re.match(r"^[A-Z0-9_]{3,64}$", serial_env):
        raise SyncBridgeError("serial_env must be an uppercase env var identifier")
    manifest = client.request(
        "GET",
        "/admin-api/photos/manifest",
        params={"ch": int(channel_number), "count": int(count)},
    )
    shots = manifest.get("shots") or []
    hub_slug = str(manifest.get("hubSlug") or "") or None
    target_dir = Path(out_dir)
    target_dir.mkdir(parents=True, exist_ok=True)

    saved_files: list[dict[str, Any]] = []
    adb_lines = [
        "#!/usr/bin/env bash",
        f"# Push geotagged camera-roll stills for CH {int(channel_number):04d} to Android DCIM",
        "set -euo pipefail",
        'cd "$(dirname "${BASH_SOURCE[0]}")"',
        f': "${{{serial_env}:?set {serial_env} to the target Android ADB serial}}"',
        f'adb -s "${{{serial_env}}}" shell mkdir -p /sdcard/DCIM/Camera',
    ]

    for shot in shots:
        idx = int(shot.get("index", len(saved_files)))
        lat, lng = _validate_gps_pair(
            float(shot["lat"]), float(shot["lng"]), hub_slug=hub_slug
        )
        fname = re.sub(r"[^A-Za-z0-9_.-]", "_", str(shot.get("filename") or f"IMG_{idx}.jpg"))
        jpg_bytes = client.request_bytes(
            "GET",
            "/admin-api/photos/jpeg",
            params={"ch": int(channel_number), "index": idx},
        )
        _verify_jpeg_exif_bytes(jpg_bytes)
        out_path = target_dir / fname
        out_path.write_bytes(jpg_bytes)
        saved_files.append(
            {
                "filename": fname,
                "bytes": len(jpg_bytes),
                "lat": lat,
                "lng": lng,
                "placeName": shot.get("placeName"),
                "make": shot.get("make"),
                "model": shot.get("model"),
            }
        )
        adb_lines.append(
            f'adb -s "${{{serial_env}}}" push "{out_path.name}" "/sdcard/DCIM/Camera/{fname}"'
        )
        adb_lines.append(
            f'adb -s "${{{serial_env}}}" shell content call '
            f'--uri content://media --method scan_file --arg "/sdcard/DCIM/Camera/{fname}" >/dev/null || true'
        )
        adb_lines.append(
            f'adb -s "${{{serial_env}}}" shell am broadcast '
            f'-a android.intent.action.MEDIA_SCANNER_SCAN_FILE '
            f'-d "file:///sdcard/DCIM/Camera/{fname}" >/dev/null'
        )

    push_script = target_dir / "push-dcim.sh"
    push_script.write_text("\n".join(adb_lines) + "\n", encoding="utf-8")
    push_script.chmod(0o755)

    return {
        "ok": True,
        "channelNumber": int(channel_number),
        "characterName": manifest.get("characterName"),
        "handset": manifest.get("handset"),
        "photoCount": len(saved_files),
        "outDir": str(target_dir),
        "pushScript": str(push_script),
        "photos": saved_files,
    }


def cmd_pull_calendar(
    client: AitownAdminClient,
    *,
    channel_number: int,
    days: int = 7,
    out_file: str | None = None,
) -> dict[str, Any]:
    ics_text = client.request_text(
        "GET",
        "/admin-api/calendar/ics",
        params={"ch": int(channel_number), "days": int(days)},
    )
    if "BEGIN:VCALENDAR" not in ics_text or "END:VCALENDAR" not in ics_text:
        raise SyncBridgeError("Invalid RFC 5545 iCalendar payload")
    if out_file:
        target = Path(out_file)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(ics_text, encoding="utf-8")
    event_count = ics_text.count("BEGIN:VEVENT")
    return {
        "ok": True,
        "channelNumber": int(channel_number),
        "days": int(days),
        "eventCount": event_count,
        "bytes": len(ics_text.encode("utf-8")),
        "outFile": str(out_file) if out_file else None,
    }


def cmd_sync_gps_fleet(
    client: AitownAdminClient,
    *,
    apply: bool = False,
    allow_env_live: bool = True,
) -> dict[str, Any]:
    live = apply or (allow_env_live and os.environ.get("PF_AITOWN_LIVE", "").strip() == "1")
    if not live:
        overview = client.request("GET", "/admin-api/overview")
        return {
            "ok": True,
            "applied": False,
            "totalCharacters": overview.get("totalCharacters", 0),
            "locationHistoryConnected": overview.get("locationHistoryConnected", 0),
            "calendarConnected": overview.get("calendarConnected", 0),
            "pendingRepliesCount": overview.get("pendingRepliesCount", 0),
        }
    gps_res = client.request(
        "POST",
        "/admin-api/location-history/attach-all",
        payload={"seedCheckpoints": True},
    )
    cal_res = client.request(
        "POST",
        "/admin-api/calendar/attach-all",
        payload={"overwrite": False},
    )
    return {
        "ok": True,
        "applied": True,
        "hubsProcessed": gps_res.get("hubsProcessed", 0),
        "residentsAttached": gps_res.get("residentsAttached", 0),
        "checkpointsSeeded": gps_res.get("checkpointsSeeded", 0),
        "calendarsUpdated": cal_res.get("residentsUpdated", 0),
    }


def _write_world_events_to_postgres(dsn: str, events_list: Sequence[Mapping[str, Any]]) -> int:
    try:
        import psycopg  # type: ignore
    except ImportError as exc:
        raise SyncBridgeError("psycopg is required to write world_events bridge rows") from exc

    sql = """
        INSERT INTO world_events (device_id, kind, payload, occurred_at)
        SELECT %s, 'visit', %s::jsonb, %s::timestamptz
        WHERE NOT EXISTS (
            SELECT 1 FROM world_events
            WHERE kind = 'visit'
              AND device_id = %s
              AND payload->>'event_key' = %s
        )
    """
    inserted = 0
    with psycopg.connect(dsn) as conn:
        with conn.cursor() as cur:
            for ev in events_list:
                dev_id = str(ev["deviceId"])
                ev_key = str(ev["eventKey"])
                payload_json = json.dumps({**ev["payload"], "event_key": ev_key})
                cur.execute(sql, (dev_id, payload_json, str(ev["occurredAt"]), dev_id, ev_key))
                inserted += int(cur.rowcount or 0)
        conn.commit()
    return inserted


def cmd_sync_world_events(
    client: AitownAdminClient,
    *,
    channels_spec: str,
    days: int = 1,
    out_jsonl: str | None = None,
    dsn: str | None = None,
    apply: bool = False,
    db_writer_fn: Any | None = None,
) -> dict[str, Any]:
    channels = parse_channels_spec(channels_spec)
    bridged_events: list[dict[str, Any]] = []

    for ch_num in channels:
        loc_data = client.request(
            "GET",
            "/admin-api/location-history",
            params={"ch": ch_num, "days": int(days)},
        )
        char_name = str(loc_data.get("characterName") or f"CH {ch_num}")
        hub_slug = str(loc_data.get("hubSlug") or "") or None
        dev_id = f"and-ch{ch_num:04d}"

        raw_visits: list[Mapping[str, Any]] = []
        for day_obj in loc_data.get("days") or []:
            for v in day_obj.get("visits") or []:
                if isinstance(v, Mapping):
                    raw_visits.append(v)

        if not raw_visits:
            live_fix = loc_data.get("liveFix") or {}
            if "lat" in live_fix and "lng" in live_fix and live_fix.get("placeName"):
                raw_visits.append(
                    {
                        "placeId": re.sub(r"[^a-z0-9-]+", "-", str(live_fix["placeName"]).lower()).strip("-"),
                        "placeName": live_fix["placeName"],
                        "lat": live_fix["lat"],
                        "lng": live_fix["lng"],
                        "durationMinutes": 15,
                        "startTimeIso": live_fix.get("timestampIso")
                        or datetime.now(timezone.utc).isoformat(),
                    }
                )

        for visit in raw_visits:
            c_lat, c_lng = _validate_gps_pair(
                float(visit["lat"]), float(visit["lng"]), hub_slug=hub_slug
            )
            place_id = str(
                visit.get("placeId")
                or re.sub(r"[^a-z0-9-]+", "-", str(visit.get("placeName") or "place").lower()).strip("-")
                or f"place-ch{ch_num:04d}"
            )
            visited_at = str(
                visit.get("startTimeIso")
                or visit.get("timestampIso")
                or datetime.now(timezone.utc).isoformat()
            )
            duration_s = max(0, int(round(float(visit.get("durationMinutes") or 0) * 60)))
            ev_key = hashlib.sha256(
                f"{ch_num}|{place_id}|{visited_at}".encode("utf-8")
            ).hexdigest()[:20]

            bridged_events.append(
                {
                    "eventKey": ev_key,
                    "channelNumber": ch_num,
                    "characterName": char_name,
                    "hubSlug": hub_slug,
                    "deviceId": dev_id,
                    "kind": "visit",
                    "occurredAt": visited_at,
                    "payload": {
                        "business_id": place_id,
                        "place_name": str(visit.get("placeName") or place_id),
                        "visited_at": visited_at,
                        "source": "aitown_location_history",
                        "duration_seconds": duration_s,
                        "lat": c_lat,
                        "lon": c_lng,
                        "channel_number": ch_num,
                        "hub_slug": hub_slug,
                    },
                }
            )

    jsonl_written = 0
    receipt_target: Path | None = None
    if out_jsonl:
        receipt_target = Path(out_jsonl)
    elif apply:
        receipt_target = Path("var/aitown-world-events.jsonl")

    if receipt_target is not None and (apply or out_jsonl is not None):
        receipt_target.parent.mkdir(parents=True, exist_ok=True)
        seen_keys: set[str] = set()
        if receipt_target.is_file():
            for line in receipt_target.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    existing = json.loads(line)
                    if isinstance(existing, Mapping) and existing.get("eventKey"):
                        seen_keys.add(str(existing["eventKey"]))
                except json.JSONDecodeError:
                    continue
        new_rows = [ev for ev in bridged_events if ev["eventKey"] not in seen_keys]
        if new_rows or not receipt_target.is_file():
            fd = os.open(
                str(receipt_target),
                os.O_WRONLY | os.O_CREAT | os.O_APPEND,
                0o600,
            )
            with os.fdopen(fd, "a", encoding="utf-8") as fh:
                for ev in new_rows:
                    fh.write(json.dumps(ev, sort_keys=True) + "\n")
            os.chmod(receipt_target, 0o600)
        jsonl_written = len(new_rows)

    db_inserted = 0
    if apply and (dsn or db_writer_fn is not None):
        if db_writer_fn is not None:
            db_inserted = int(db_writer_fn(bridged_events))
        elif dsn:
            db_inserted = _write_world_events_to_postgres(dsn, bridged_events)

    return {
        "ok": True,
        "applied": bool(apply),
        "channels": channels,
        "visitsFound": len(bridged_events),
        "jsonlReceipt": str(receipt_target) if receipt_target else None,
        "jsonlWritten": jsonl_written,
        "postgresInserted": db_inserted,
    }


def _load_fleet_sync_origins(path: Path) -> dict[str, int]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        raw = data.get("byOrigin") if isinstance(data, Mapping) else None
        if isinstance(raw, Mapping):
            return {str(k): int(v) for k, v in list(raw.items())[-31:]}
    except (OSError, ValueError, TypeError) as exc:
        print(
            f"[aitown_sync] ignoring unreadable fleet state {path}: {redact_error_text(str(exc))}",
            file=sys.stderr,
        )
    return {}


def _should_apply_fleet_sync(
    origin: str,
    state_file: str | Path | None,
    interval_sec: int,
) -> tuple[bool, int]:
    if interval_sec <= 0 or not state_file:
        return True, 0
    now_s = int(datetime.now(timezone.utc).timestamp())
    by_origin = _load_fleet_sync_origins(Path(state_file))
    last_s = int(by_origin.get(origin) or 0)
    age_s = now_s - last_s
    if last_s > 0 and 0 <= age_s < interval_sec:
        return False, max(1, interval_sec - age_s)
    return True, 0


def _record_fleet_sync(origin: str, state_file: str | Path | None) -> None:
    if not state_file:
        return
    path = Path(state_file)
    path.parent.mkdir(parents=True, exist_ok=True)
    by_origin = _load_fleet_sync_origins(path)
    by_origin[origin] = int(datetime.now(timezone.utc).timestamp())
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"byOrigin": by_origin}, indent=2, sort_keys=True) + "\n")
    os.chmod(path, 0o600)


def cmd_run_tick(
    client: AitownAdminClient,
    *,
    dsn: str | None = None,
    sim_ledger_path: str | None = None,
    device_id: str | None = None,
    limit: int = 20,
    live_sms: bool = False,
    gammu_bin: str = "gammu",
    gammurc_dir: str = "secrets",
    sender_fn: Any | None = None,
    dry_run: bool = False,
    fleet_state_file: str | Path | None = "var/aitown-fleet-sync-state.json",
    fleet_sync_interval_sec: int = 3600,
) -> dict[str, Any]:
    status_res = cmd_status(client, dsn=dsn, sim_ledger_path=sim_ledger_path)
    try:
        recover_res = cmd_sms_recover(client)
    except SyncBridgeError as exc:
        if "(404)" in str(exc):
            recover_res = {
                "ok": True,
                "skipped": "not_deployed_404",
                "requeuedCount": 0,
                "failedCount": 0,
            }
        else:
            raise
    pump_res = cmd_pump_sms(
        client,
        device_id=device_id,
        limit=limit,
        live=live_sms,
        sim_ledger_path=sim_ledger_path,
        gammu_bin=gammu_bin,
        gammurc_dir=gammurc_dir,
        sender_fn=sender_fn,
    )
    origin_key = str(getattr(client, "base_url", "default"))
    do_apply = not dry_run
    retry_after = 0
    if do_apply:
        do_apply, retry_after = _should_apply_fleet_sync(
            origin_key, fleet_state_file, int(fleet_sync_interval_sec)
        )
    gps_res = cmd_sync_gps_fleet(client, apply=do_apply, allow_env_live=False)
    if do_apply and gps_res.get("applied"):
        _record_fleet_sync(origin_key, fleet_state_file)
    elif not dry_run and not do_apply:
        gps_res["throttled"] = True
        gps_res["nextFullSyncInSec"] = retry_after
    return {
        "ok": True,
        "tickAt": datetime.now(timezone.utc).isoformat(),
        "status": status_res,
        "smsRecover": recover_res,
        "pumpSms": pump_res,
        "syncGpsFleet": gps_res,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Sync phone-farm real SIMs & Gmails with aitown.tv and bridge Gammu SMS."
    )
    parser.add_argument(
        "--base-url",
        default=os.environ.get("AITOWN_BASE_URL", "https://aitown.tv"),
        help="AI Town admin origin (default: https://aitown.tv)",
    )
    parser.add_argument(
        "--token-file",
        default=None,
        help="Path to 0600 file containing ADMIN_TOKEN (default: ~/.aitown-admin-token or AITOWN_ADMIN_TOKEN env)",
    )
    parser.add_argument(
        "--if-configured",
        "--graceful-unconfigured",
        dest="if_configured",
        action="store_true",
        help="Exit 0 cleanly when admin credentials are not yet provisioned on this host",
    )

    sub = parser.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="Show redacted aitown.tv + phone-farm sync status")
    p_status.add_argument("--dsn-file", default=None, help="File containing Postgres DSN (or set DATABASE_URL)")
    p_status.add_argument("--sim-ledger", default=None)

    p_sync = sub.add_parser("sync-identities", help="Validate and push real SIMs & Gmails to aitown.tv")
    p_sync.add_argument("--sim-ledger", default=None, help="Path to git-ignored SIM ledger JSON")
    p_sync.add_argument("--accounts-json", default=None, help="Path to git-ignored accounts JSON")
    p_sync.add_argument("--dsn-file", default=None, help="File containing Postgres DSN (or set DATABASE_URL)")
    p_sync.add_argument(
        "--apply",
        action="store_true",
        help="Execute POST /admin-api/pool/import (omit for dry-run validation)",
    )

    p_pump = sub.add_parser("pump-sms", help="Claim queued SMS from aitown.tv and dispatch via SmsGateway/Gammu")
    p_pump.add_argument("--device-id", default=None, help="Filter outbox to one modem device_id")
    p_pump.add_argument("--limit", type=int, default=20)
    p_pump.add_argument("--sim-ledger", default=None, help="SIM ledger JSON for SmsGateway sender verification")
    p_pump.add_argument("--gammu-bin", default="gammu")
    p_pump.add_argument("--gammurc-dir", default="secrets")
    p_pump.add_argument(
        "--live",
        action="store_true",
        help="Claim outbox and invoke SmsGateway/Gammu modem (or set PF_AITOWN_SMS_LIVE=1)",
    )

    p_rec = sub.add_parser("sms-recover", help="Requeue stale sending SMS claims in aitown.tv outbox")
    p_rec.add_argument("--stale-after-ms", type=int, default=300_000)
    p_rec.add_argument("--max-attempts", type=int, default=3)

    p_in = sub.add_parser(
        "push-inbound",
        help="Forward inbound modem SMS via --payload-file, --stdin-json, or multi-part gammu-smsd env",
    )
    p_in.add_argument("--payload-file", default=None, help="JSON file with fromPhone, toPhone, body, externalId, deviceId")
    p_in.add_argument("--stdin-json", action="store_true", help="Read inbound JSON payload from stdin")
    p_in.add_argument("--channel", dest="channel_number", type=int, default=None)
    p_in.add_argument("--external-id", default=None)
    p_in.add_argument("--device-id", default=None, help="Modem slot / deviceId override (defaults to PHONE_ID)")

    p_pull_gps = sub.add_parser(
        "pull-gps-track",
        help="Pull character Google Location History (Timeline.json, GPX 1.1, or Android AOSP replay script)",
    )
    p_pull_gps.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_pull_gps.add_argument("--days", type=int, default=7)
    p_pull_gps.add_argument(
        "--format",
        dest="fmt",
        choices=("timeline", "gpx", "android-replay"),
        default="gpx",
    )
    p_pull_gps.add_argument("--out-file", default=None)
    p_pull_gps.add_argument("--serial-env", default="PF_SERIAL_PHONE_1")
    p_pull_gps.add_argument(
        "--pace-sec",
        type=float,
        default=0.0,
        help="Optional sleep seconds between replayed GPS fixes (default: 0)",
    )

    p_push_gps = sub.add_parser(
        "push-gps-fixes",
        help="Push phone-farm GPS fixes or Takeout JSON/GPX to a character's Google Location History",
    )
    p_push_gps.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_push_gps.add_argument("--fixes-file", default=None)
    p_push_gps.add_argument("--dsn-file", default=None)
    p_push_gps.add_argument("--device-id", default=None)
    p_push_gps.add_argument("--limit", type=int, default=100)
    p_push_gps.add_argument("--apply", action="store_true")

    p_cam = sub.add_parser(
        "pull-camera-roll",
        help="Download EXIF-geotagged camera-roll JPEGs and generate ADB DCIM media-scan script",
    )
    p_cam.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_cam.add_argument("--count", type=int, default=5)
    p_cam.add_argument("--out-dir", required=True)
    p_cam.add_argument("--serial-env", default="PF_SERIAL_PHONE_1")

    p_cal = sub.add_parser(
        "pull-calendar",
        help="Pull RFC 5545 .ics character schedule feed for DAVx5 / Android calendar sync",
    )
    p_cal.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_cal.add_argument("--days", type=int, default=7)
    p_cal.add_argument("--out-file", default=None)

    p_fleet = sub.add_parser(
        "sync-gps-fleet",
        help="Verify or refresh fleet-wide Location History checkpoints and .ics calendar attachments",
    )
    p_fleet.add_argument("--apply", action="store_true")

    p_we = sub.add_parser(
        "sync-world-events",
        help="Pull character location visits and write idempotent JSONL / Postgres bridge receipts",
    )
    p_we.add_argument("--channels", required=True, help="Channel list/ranges, e.g. 1-10,110")
    p_we.add_argument("--days", type=int, default=1)
    p_we.add_argument("--out-jsonl", default=None)
    p_we.add_argument("--dsn-file", default=None)
    p_we.add_argument("--apply", action="store_true")

    p_tick = sub.add_parser(
        "run-tick",
        help="Execute status + sms-recover + pump-sms + sync-gps-fleet --apply in one idempotent sweep",
    )
    p_tick.add_argument("--dsn-file", default=None)
    p_tick.add_argument("--sim-ledger", default=None)
    p_tick.add_argument("--device-id", default=None)
    p_tick.add_argument("--limit", type=int, default=20)
    p_tick.add_argument("--gammu-bin", default="gammu")
    p_tick.add_argument("--gammurc-dir", default="secrets")
    p_tick.add_argument("--live-sms", action="store_true")
    p_tick.add_argument("--dry-run", action="store_true")
    p_tick.add_argument(
        "--fleet-state-file",
        default=os.environ.get("PF_AITOWN_FLEET_STATE_FILE", "var/aitown-fleet-sync-state.json"),
    )
    p_tick.add_argument(
        "--fleet-sync-interval-sec",
        type=int,
        default=int(os.environ.get("PF_AITOWN_FLEET_SYNC_INTERVAL_SEC", "3600")),
    )

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    raw_args = list(sys.argv[1:] if argv is None else argv)
    for arg in raw_args:
        for forbidden in FORBIDDEN_CLI_FLAGS:
            if arg == forbidden or arg.startswith(f"{forbidden}="):
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "error": f"Refusing {forbidden} on CLI argv; pass file/stdin/env so secrets and PII stay out of process listings.",
                        }
                    ),
                    file=sys.stderr,
                )
                return 2

    parser = build_parser()
    args = parser.parse_args(raw_args)

    try:
        try:
            token = load_admin_token(args.token_file)
        except UnconfiguredTokenError:
            if getattr(args, "if_configured", False):
                print(json.dumps({"ok": True, "skipped": "unconfigured"}))
                return 0
            raise
        client = AitownAdminClient(args.base_url, token)

        if args.command == "status":
            out = cmd_status(
                client,
                dsn=load_dsn(args.dsn_file),
                sim_ledger_path=args.sim_ledger,
            )
        elif args.command == "sync-identities":
            out = cmd_sync_identities(
                client,
                sim_ledger_path=args.sim_ledger,
                accounts_json_path=args.accounts_json,
                dsn=load_dsn(args.dsn_file),
                apply=bool(args.apply),
            )
        elif args.command == "pump-sms":
            out = cmd_pump_sms(
                client,
                device_id=args.device_id,
                limit=args.limit,
                live=bool(args.live),
                sim_ledger_path=args.sim_ledger,
                gammu_bin=args.gammu_bin,
                gammurc_dir=args.gammurc_dir,
            )
        elif args.command == "sms-recover":
            out = cmd_sms_recover(
                client,
                stale_after_ms=args.stale_after_ms,
                max_attempts=args.max_attempts,
            )
        elif args.command == "push-inbound":
            if args.payload_file:
                in_data = json.loads(Path(args.payload_file).read_text(encoding="utf-8"))
            elif args.stdin_json:
                in_data = json.loads(sys.stdin.read())
            else:
                in_data = extract_gammu_inbound_env()
            resolved_dev_id = (
                args.device_id
                or in_data.get("deviceId")
                or os.environ.get("PHONE_ID")
                or os.environ.get("PF_MODEM_DEVICE_ID")
            )
            out = cmd_push_inbound(
                client,
                from_phone=str(in_data.get("fromPhone") or in_data.get("from") or ""),
                to_phone=in_data.get("toPhone") or in_data.get("to"),
                channel_number=args.channel_number or in_data.get("channelNumber"),
                body=str(in_data.get("body") or ""),
                external_id=args.external_id or in_data.get("externalId"),
                device_id=resolved_dev_id,
            )
        elif args.command == "pull-gps-track":
            out = cmd_pull_gps_track(
                client,
                channel_number=args.channel_number,
                days=args.days,
                fmt=args.fmt,
                out_file=args.out_file,
                serial_env=args.serial_env,
                pace_sec=args.pace_sec,
            )
        elif args.command == "push-gps-fixes":
            out = cmd_push_gps_fixes(
                client,
                channel_number=args.channel_number,
                fixes_file=args.fixes_file,
                dsn=load_dsn(args.dsn_file),
                device_id=args.device_id,
                limit=args.limit,
                apply=bool(args.apply),
            )
        elif args.command == "pull-camera-roll":
            out = cmd_pull_camera_roll(
                client,
                channel_number=args.channel_number,
                count=args.count,
                out_dir=args.out_dir,
                serial_env=args.serial_env,
            )
        elif args.command == "pull-calendar":
            out = cmd_pull_calendar(
                client,
                channel_number=args.channel_number,
                days=args.days,
                out_file=args.out_file,
            )
        elif args.command == "sync-gps-fleet":
            out = cmd_sync_gps_fleet(
                client,
                apply=bool(args.apply),
            )
        elif args.command == "sync-world-events":
            out = cmd_sync_world_events(
                client,
                channels_spec=args.channels,
                days=args.days,
                out_jsonl=args.out_jsonl,
                dsn=load_dsn(args.dsn_file),
                apply=bool(args.apply),
            )
        elif args.command == "run-tick":
            out = cmd_run_tick(
                client,
                dsn=load_dsn(args.dsn_file),
                sim_ledger_path=args.sim_ledger,
                device_id=args.device_id,
                limit=args.limit,
                live_sms=bool(args.live_sms),
                gammu_bin=args.gammu_bin,
                gammurc_dir=args.gammurc_dir,
                dry_run=bool(args.dry_run),
                fleet_state_file=args.fleet_state_file,
                fleet_sync_interval_sec=args.fleet_sync_interval_sec,
            )
        else:
            raise SyncBridgeError(f"Unknown command {args.command}")

        print(json.dumps(out, indent=2))
        return 0
    except SyncBridgeError as exc:
        print(json.dumps({"ok": False, "error": redact_error_text(str(exc))}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
