#!/usr/bin/env python3
"""1:1 Character Android Emulator (Redroid ARM64), Real SIM Bridge, & Sticky-IP / Geo-Lock Orchestrator.

Provisions and governs dedicated per-character Android 14 instances on `spark` (`aarch64` +
`binder_linux` + `/dev/net/tun`), bridged 1:1 to physical/eUICC SIM slots (`Gammu` / USB LTE
modem or sticky mobile/residential WireGuard / `tun2socks` tunnel) with a fail-closed `iptables`
kill-switch so every character account only ever logs in from its single bound device (`L3`),
pinned sticky IP/CIDR (`P8`), and assigned Carolinas metro bounding box (`L6`).

Security invariants:
  - No secrets, tokens, DSNs, passwords, or raw exit IPs are accepted on CLI `argv`
    (`--token`, `--dsn`, `--password`, `--observed-ip` are refused; use env or `0600` files).
  - Both `--token-file` and default `~/.aitown-admin-token` enforce `0600` file permissions.
  - Non-loopback plain `http://` base URLs are refused.
  - Instance directories and Android `/data` volumes are created `0700` so Google login state,
    cookies, and Keystore blobs stay isolated per character on disk across hibernations.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import math
import os
import platform
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

FORBIDDEN_CLI_FLAGS = (
    "--token",
    "--dsn",
    "--password",
    "--app-password",
    "--totp-secret",
    "--oauth-refresh-token",
    "--recovery-phone",
    "--observed-ip",
    "--proxy-url",
)
HOME_SIGNUP_MAX_RADIUS_M = 75.0
MAX_LIFETIME_ACCESS_RADIUS_M = 25_000.0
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

DEFAULT_DEV_ROOT = Path("/dev")
DEFAULT_PROC_MODULES = Path("/proc/modules")
DEFAULT_SYS_BINDER = Path("/sys/module/binder_linux")


class AndroidManagerError(RuntimeError):
    """Validation, security, L3/L6/P8/P11 policy, or HTTP error."""


class UnconfiguredAdminTokenError(AndroidManagerError):
    """Admin token is not yet provisioned in env or token file."""


def mask_ip(raw_ip: str | None) -> str:
    if not raw_ip:
        return "***"
    parts = str(raw_ip).strip().split(".")
    if len(parts) == 4:
        return f"{parts[0]}.{parts[1]}.*.*"
    return "***"


def mask_imei(imei: str | None) -> str:
    if not imei or len(imei) < 15:
        return "***"
    return f"{imei[:6]}*****{imei[-4:]}"


def redact_text(raw: str) -> str:
    if not raw:
        return ""
    scrubbed = re.sub(r"(//)([^/@]+)(@)", r"\1***\3", raw)
    scrubbed = re.sub(r"(?i)\bbearer\s+\S+", "Bearer [redacted]", scrubbed)
    scrubbed = re.sub(r"\b(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}\b", r"\1.*.*", scrubbed)
    scrubbed = re.sub(r"\b\d{14,22}\b", "[redacted]", scrubbed)
    return scrubbed[:280]


def is_valid_luhn_imei(imei: str) -> bool:
    if not isinstance(imei, str) or not re.match(r"^\d{15}$", imei):
        return False
    total = 0
    for idx in range(14):
        n = int(imei[idx])
        if idx % 2 == 1:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    check = (10 - (total % 10)) % 10
    return check == int(imei[14])


def validate_non_voip_carrier(carrier: str) -> None:
    alnum = "".join(ch for ch in (carrier or "").casefold() if ch.isalnum())
    if any(pat in alnum for pat in VOIP_PATTERNS):
        raise AndroidManagerError(f"VOIP carrier refused (P11): {carrier!r}")


def validate_public_exit_ip(raw_ip: str) -> ipaddress.IPv4Address:
    try:
        ip_obj = ipaddress.IPv4Address(raw_ip.strip())
    except ValueError as exc:
        raise AndroidManagerError("Invalid IPv4 exit address") from exc
    if (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or ip_obj in ipaddress.IPv4Network("100.64.0.0/10")
        or ip_obj in ipaddress.IPv4Network("198.18.0.0/15")
    ):
        raise AndroidManagerError(
            f"Radioactive/non-public exit IP refused (P8): {mask_ip(raw_ip)}"
        )
    return ip_obj


def validate_public_cidr(raw_cidr: str) -> str:
    cleaned = raw_cidr.strip()
    try:
        net = ipaddress.IPv4Network(cleaned, strict=False)
    except ValueError as exc:
        raise AndroidManagerError(f"Invalid IPv4 CIDR {cleaned!r}") from exc
    if net.prefixlen < 8:
        raise AndroidManagerError(f"Sticky IPv4 CIDR prefix too broad: {cleaned!r}")
    validate_public_exit_ip(str(net.network_address))
    return str(net)


def haversine_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6_371_000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * (math.sin(dlam / 2.0) ** 2)
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def validate_carolinas_geo_lock(hub_slug: str, lat: float, lng: float) -> None:
    if abs(lat) < 1e-5 and abs(lng) < 1e-5:
        raise AndroidManagerError("Refusing (0, 0) Null Island coordinate")
    bounds = CAROLINAS_HUB_BBOXES.get(hub_slug.strip().lower())
    if bounds is None:
        raise AndroidManagerError(f"Unknown Carolinas hub {hub_slug!r}")
    lat_min, lat_max, lon_min, lon_max = bounds
    if not (lat_min <= lat <= lat_max and lon_min <= lng <= lon_max):
        raise AndroidManagerError(
            f"OutsideMetro (L6): ({lat:.5f}, {lng:.5f}) leaves {hub_slug} bbox {bounds}"
        )


def validate_base_url(raw_url: str) -> str:
    parsed = urllib.parse.urlparse(raw_url.strip())
    if parsed.scheme not in ("https", "http") or not parsed.hostname:
        raise AndroidManagerError("Invalid base URL")
    host = parsed.hostname.lower()
    if parsed.scheme == "http" and host not in ("127.0.0.1", "localhost", "::1"):
        raise AndroidManagerError(
            f"Refusing insecure http:// to non-loopback host {host!r}; use https://"
        )
    return raw_url.strip().rstrip("/")


def _assert_token_file_0600(path: Path) -> None:
    mode = path.stat().st_mode & 0o077
    if mode != 0:
        raise AndroidManagerError(
            f"Token file {path} must have 0600 permissions (got 0o{mode:03o} group/other)"
        )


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
            raise UnconfiguredAdminTokenError(f"Token file not found: {path}")
        _assert_token_file_0600(path)
        tok = path.read_text(encoding="utf-8").strip()
        if tok:
            return tok
        raise UnconfiguredAdminTokenError(f"Token file is empty: {path}")
    for key in ("AITOWN_ADMIN_TOKEN", "ADMIN_TOKEN"):
        val = str(env.get(key, "")).strip()
        if val:
            return val
    default_file = _resolve_default_token_file(environ)
    if default_file.is_file():
        _assert_token_file_0600(default_file)
        tok = default_file.read_text(encoding="utf-8").strip()
        if tok:
            return tok
    raise UnconfiguredAdminTokenError(
        "Missing admin token: set AITOWN_ADMIN_TOKEN or create ~/.aitown-admin-token"
    )


def _load_optional_client(
    base_url: str,
    token_file: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> "AitownDevicesClient | None":
    if token_file:
        tok = load_admin_token(token_file, environ=environ)
        return AitownDevicesClient(base_url, tok)
    try:
        tok = load_admin_token(None, environ=environ)
    except UnconfiguredAdminTokenError:
        return None
    return AitownDevicesClient(base_url, tok)


def parse_channels_spec(raw_spec: str) -> list[int]:
    if not raw_spec or not raw_spec.strip():
        raise AndroidManagerError("Channel specification cannot be empty")
    channels: set[int] = set()
    for part in raw_spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            lo_s, hi_s = token.split("-", 1)
            if not lo_s.strip().isdigit() or not hi_s.strip().isdigit():
                raise AndroidManagerError(f"Invalid channel range {token!r}")
            lo, hi = int(lo_s.strip()), int(hi_s.strip())
            if lo < 1 or hi < lo or hi > 10_000:
                raise AndroidManagerError(f"Out-of-bounds channel range {token!r}")
            channels.update(range(lo, hi + 1))
        else:
            if not token.isdigit():
                raise AndroidManagerError(f"Invalid channel number {token!r}")
            ch = int(token)
            if ch < 1 or ch > 10_000:
                raise AndroidManagerError(f"Out-of-bounds channel number {ch}")
            channels.add(ch)
    if not channels:
        raise AndroidManagerError("No valid channels parsed from specification")
    return sorted(channels)


class AitownDevicesClient:
    def __init__(self, base_url: str, token: str, timeout: float = 25.0) -> None:
        self.base_url = validate_base_url(base_url)
        if not token or not token.strip():
            raise AndroidManagerError("Admin token is empty")
        self._token = token.strip()
        self.timeout = timeout

    def _build_url(self, path: str, params: Mapping[str, Any] | None = None) -> tuple[str, str]:
        rel = path if path.startswith("/") else f"/{path}"
        url = f"{self.base_url}{rel}"
        if params:
            q = {k: str(v) for k, v in params.items() if v is not None}
            if q:
                url = f"{url}?{urllib.parse.urlencode(q)}"
        return rel, url

    def _format_http_error(self, method: str, rel: str, err: urllib.error.HTTPError) -> AndroidManagerError:
        try:
            body = json.loads(err.read().decode("utf-8", errors="replace"))
            detail = redact_text(str(body.get("error") or f"HTTP {err.code}"))
        except Exception:
            detail = f"HTTP {err.code}"
        return AndroidManagerError(f"{method} {rel} failed ({err.code}): {detail}")

    def request(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        payload: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        rel, url = self._build_url(path, params)
        data = None
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
            "User-Agent": "phone-farm-android-manager/1.1",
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
            raise AndroidManagerError(
                f"{method} {rel} network error: {redact_text(str(err.reason))}"
            ) from err

    def request_bytes(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
    ) -> bytes:
        rel, url = self._build_url(path, params)
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "*/*",
            "User-Agent": "phone-farm-android-manager/1.1",
        }
        req = urllib.request.Request(url, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as err:
            raise self._format_http_error(method, rel, err) from err
        except urllib.error.URLError as err:
            raise AndroidManagerError(
                f"{method} {rel} network error: {redact_text(str(err.reason))}"
            ) from err

    def request_text(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
    ) -> str:
        return self.request_bytes(method, path, params=params).decode("utf-8")


def cmd_provision(
    client: AitownDevicesClient,
    *,
    channel_number: int,
    instances_dir: Path,
) -> dict[str, Any]:
    bundle = client.request(
        "GET",
        "/admin-api/devices/bundle",
        params={"ch": int(channel_number)},
    )
    device = bundle.get("device") or {}
    files = bundle.get("files") or {}
    imei = str(device.get("imei") or "")
    if not is_valid_luhn_imei(imei):
        raise AndroidManagerError(f"Invalid Luhn IMEI returned for CH {channel_number:04d}")
    validate_non_voip_carrier(str(device.get("simOperatorName") or ""))
    hub_slug = str(device.get("hubSlug") or "")
    validate_carolinas_geo_lock(
        hub_slug, float(bundle["liveLat"]), float(bundle["liveLng"])
    )

    raw_inst_name = str(bundle.get("instanceDirName") or f"ch{int(channel_number):04d}")
    if not re.match(r"^[A-Za-z0-9_-]{1,32}$", raw_inst_name):
        raise AndroidManagerError(f"Unsafe instanceDirName {raw_inst_name!r}")
    inst_dir = instances_dir / raw_inst_name
    data_dir = inst_dir / "data"
    instances_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(instances_dir, 0o700)
    inst_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(inst_dir, 0o700)
    os.chmod(data_dir, 0o700)
    if str(device.get("egressMode") or "") == "wireguard_sticky":
        wg_conf = inst_dir / "wg0.conf"
        if not wg_conf.exists():
            fd = os.open(str(wg_conf), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            os.close(fd)
        os.chmod(wg_conf, 0o600)

    written: list[str] = []
    for name, content in files.items():
        safe_name = re.sub(r"[^A-Za-z0-9_.-]", "_", str(name))
        if safe_name in ("", ".", "..") or "/" in safe_name:
            raise AndroidManagerError(f"Unsafe bundle filename {safe_name!r}")
        out_path = inst_dir / safe_name
        out_path.write_text(str(content), encoding="utf-8")
        os.chmod(out_path, 0o750 if safe_name.endswith((".sh", ".py")) else 0o600)
        written.append(safe_name)

    masked_imei_val = str(device.get("maskedImei") or mask_imei(imei))
    manifest_out = inst_dir / "device-manifest.json"
    manifest_out.write_text(
        json.dumps(
            {
                "channelNumber": int(channel_number),
                "characterName": bundle.get("characterName"),
                "deviceId": device.get("deviceId"),
                "runtimeKind": device.get("runtimeKind"),
                "marketingName": device.get("marketingName"),
                "model": device.get("model"),
                "maskedImei": masked_imei_val,
                "androidId": device.get("androidId"),
                "wifiMac": device.get("wifiMac"),
                "wifiBssid": device.get("wifiBssid"),
                "wifiSsid": device.get("wifiSsid"),
                "mccMnc": device.get("mccMnc"),
                "simOperatorName": device.get("simOperatorName"),
                "modemSlot": device.get("modemSlot"),
                "adbPort": device.get("adbPort"),
                "egressMode": device.get("egressMode"),
                "stickyIpCidr": device.get("stickyIpCidr"),
                "pinnedExitIp": device.get("pinnedExitIp"),
                "expectedAsn": device.get("expectedAsn"),
                "geoLock": device.get("geoLock"),
                "timezone": device.get("timezone"),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    os.chmod(manifest_out, 0o600)

    origin_seal = bundle.get("gmailOriginSeal")
    if isinstance(origin_seal, Mapping) and str(origin_seal.get("signupState") or "") == "sealed":
        seal_out = inst_dir / "gmail-origin-seal.json"
        seal_out.write_text(
            json.dumps(
                {
                    "channelNumber": int(channel_number),
                    "characterName": bundle.get("characterName"),
                    "email": origin_seal.get("email"),
                    "signupState": "sealed",
                    "signupDeviceId": origin_seal.get("signupDeviceId"),
                    "signupHomeAddress": origin_seal.get("signupHomeAddress"),
                    "signupHomeLat": origin_seal.get("signupHomeLat"),
                    "signupHomeLng": origin_seal.get("signupHomeLng"),
                    "signupHubSlug": origin_seal.get("signupHubSlug"),
                    "signupRegionState": origin_seal.get("signupRegionState"),
                    "signupTimezone": origin_seal.get("signupTimezone", "America/New_York"),
                    "signupStickyCidr": origin_seal.get("signupStickyCidr"),
                    "maskedSignupExitIp": origin_seal.get("maskedSignupExitIp"),
                    "signupAsn": origin_seal.get("signupAsn"),
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        os.chmod(seal_out, 0o600)

    return {
        "ok": True,
        "channelNumber": int(channel_number),
        "characterName": bundle.get("characterName"),
        "deviceId": device.get("deviceId"),
        "marketingName": device.get("marketingName"),
        "maskedImei": masked_imei_val,
        "mccMnc": device.get("mccMnc"),
        "modemSlot": device.get("modemSlot"),
        "instanceDir": str(inst_dir),
        "persistentDataDir": str(data_dir),
        "filesWritten": sorted(written),
    }


def cmd_configure_device(
    client: AitownDevicesClient,
    *,
    channel_number: int,
    config: Mapping[str, Any],
    instances_dir: Path,
) -> dict[str, Any]:
    if not isinstance(config, Mapping):
        raise AndroidManagerError("Device configuration must be a JSON object")

    payload: dict[str, Any] = {"channelNumber": int(channel_number)}
    if config.get("carrier") is not None:
        carrier = str(config["carrier"]).strip()
        if carrier:
            validate_non_voip_carrier(carrier)
            payload["carrier"] = carrier
    if config.get("pinnedExitIp") is not None:
        raw_ip = str(config["pinnedExitIp"]).strip()
        if raw_ip:
            validate_public_exit_ip(raw_ip)
        payload["pinnedExitIp"] = raw_ip
    if config.get("stickyIpCidr") is not None:
        raw_cidr = str(config["stickyIpCidr"]).strip()
        if raw_cidr:
            raw_cidr = validate_public_cidr(raw_cidr)
        payload["stickyIpCidr"] = raw_cidr

    for key in ("runtimeKind", "egressMode", "expectedAsn", "proxyEndpoint", "modemSlot", "hubSlug"):
        if key in config and config[key] is not None:
            payload[key] = str(config[key]).strip()
    if "idx" in config and config["idx"] is not None:
        payload["idx"] = int(config["idx"])

    configured = client.request("POST", "/admin-api/devices/configure", payload=payload)
    provisioned = cmd_provision(
        client,
        channel_number=int(channel_number),
        instances_dir=instances_dir,
    )
    return {
        "ok": True,
        "channelNumber": int(channel_number),
        "deviceId": provisioned.get("deviceId") or configured.get("deviceId"),
        "runtimeKind": configured.get("runtimeKind"),
        "egressMode": configured.get("egressMode"),
        "stickyIpCidr": configured.get("stickyIpCidr"),
        "maskedPinnedExitIp": configured.get("maskedPinnedExitIp")
        or mask_ip(configured.get("pinnedExitIp")),
        "expectedAsn": configured.get("expectedAsn"),
        "provision": provisioned,
    }


def cmd_provision_fleet(
    client: AitownDevicesClient,
    *,
    instances_dir: Path,
    channels_spec: str | None = None,
    hub_slug: str | None = None,
    limit: int = 50,
    all_channels: bool = False,
    workers: int = 1,
) -> dict[str, Any]:
    if not all_channels and not channels_spec and not hub_slug:
        raise AndroidManagerError("Provide --all, --channels, and/or --hub for provision-fleet")
    resolved: set[int] = set(range(1, 1621)) if all_channels else set()
    if channels_spec:
        resolved.update(parse_channels_spec(channels_spec))
    if hub_slug:
        clean_hub = hub_slug.strip().lower()
        if clean_hub not in CAROLINAS_HUB_BBOXES:
            raise AndroidManagerError(f"Unknown Carolinas hub {hub_slug!r}")
        capped_limit = max(1, min(int(limit), 200))
        listing = client.request(
            "GET",
            "/admin-api/characters",
            params={"hub": clean_hub, "limit": capped_limit},
        )
        items = (listing.get("items") or [])[:capped_limit]
        for row in items:
            ch_val = row.get("channelNumber")
            if ch_val is None and isinstance(row.get("character"), Mapping):
                ch_val = row["character"].get("channelNumber")
            if ch_val is not None:
                resolved.add(int(ch_val))

    ordered = sorted(resolved)
    max_workers = max(1, min(int(workers), 24))
    if max_workers > 1 and len(ordered) > 1:
        with ThreadPoolExecutor(max_workers=min(max_workers, len(ordered))) as pool:
            provisioned = list(
                pool.map(
                    lambda ch: cmd_provision(
                        client, channel_number=ch, instances_dir=instances_dir
                    ),
                    ordered,
                )
            )
    else:
        provisioned = [
            cmd_provision(client, channel_number=ch, instances_dir=instances_dir)
            for ch in ordered
        ]
    provisioned.sort(key=lambda row: int(row.get("channelNumber") or 0))
    return {
        "ok": True,
        "channels": ordered,
        "provisionedCount": len(provisioned),
        "instancesDir": str(instances_dir),
        "instances": provisioned,
    }


def evaluate_local_probe(
    manifest: Mapping[str, Any],
    probe: Mapping[str, Any],
    *,
    seal: Mapping[str, Any] | None = None,
) -> None:
    expected_dev = str(manifest.get("deviceId") or "")
    probe_dev = str(probe.get("deviceId") or expected_dev)
    if probe_dev != expected_dev:
        raise AndroidManagerError(
            f"One-Device Law (L3): expected {expected_dev}, got {probe_dev}"
        )

    obs_ip = validate_public_exit_ip(str(probe.get("observedIp") or ""))
    lat = float(probe["lat"])
    lng = float(probe["lng"])

    if seal and str(seal.get("signupState") or "") == "sealed":
        seal_dev = str(seal.get("signupDeviceId") or "")
        if seal_dev and probe_dev != seal_dev:
            raise AndroidManagerError(
                f"Immutable Origin Seal (L3): Gmail bound to {seal_dev}, refused on {probe_dev}"
            )
        seal_cidr = str(seal.get("signupStickyCidr") or "")
        if seal_cidr:
            seal_net = ipaddress.IPv4Network(seal_cidr, strict=False)
            if obs_ip not in seal_net:
                raise AndroidManagerError(
                    f"Immutable Origin Seal (P8): {mask_ip(str(obs_ip))} outside signup subnet {seal_cidr}"
                )
        seal_asn = str(seal.get("signupAsn") or "").strip().upper()
        obs_asn = str(probe.get("observedAsn") or "").strip().upper()
        if seal_asn and (not obs_asn or seal_asn != obs_asn):
            raise AndroidManagerError(
                f"Immutable Origin Seal (P8): exit ASN {obs_asn or 'missing'} drifted from {seal_asn}"
            )
        seal_reg = str(seal.get("signupRegionState") or "").strip().upper()
        obs_reg = str(probe.get("ipRegionState") or "").strip().upper()
        if seal_reg and (not obs_reg or obs_reg != seal_reg):
            raise AndroidManagerError(
                f"Immutable Origin Seal (L6): exit IP state {obs_reg or 'missing'} drifted from {seal_reg}"
            )
        if seal.get("signupHomeLat") is not None and seal.get("signupHomeLng") is not None:
            dist_m = haversine_meters(
                float(seal["signupHomeLat"]),
                float(seal["signupHomeLng"]),
                lat,
                lng,
            )
            if dist_m > MAX_LIFETIME_ACCESS_RADIUS_M:
                raise AndroidManagerError(
                    f"Immutable Origin Seal (L6): GPS is {dist_m / 1000.0:.1f}km from signup home (>25km cap)"
                )

    cidr_s = manifest.get("stickyIpCidr")
    pinned_s = manifest.get("pinnedExitIp")
    if cidr_s:
        net = ipaddress.IPv4Network(str(cidr_s), strict=False)
        if obs_ip not in net:
            raise AndroidManagerError(
                f"Blocked IP mismatch: {mask_ip(str(obs_ip))} outside sticky {cidr_s}"
            )
    elif pinned_s and str(obs_ip) != str(pinned_s):
        raise AndroidManagerError(
            f"Blocked IP mismatch: {mask_ip(str(obs_ip))} != pinned {mask_ip(str(pinned_s))}"
        )

    geo_lock = manifest.get("geoLock") or {}
    hub_slug = str(geo_lock.get("hubSlug") or "")
    validate_carolinas_geo_lock(hub_slug, lat, lng)

    tz = str(probe.get("timezone") or "America/New_York")
    if tz != str(manifest.get("timezone") or "America/New_York"):
        raise AndroidManagerError(f"Blocked timezone drift: {tz}")

    reg = str(probe.get("ipRegionState") or "").strip().upper()
    if reg and reg not in ("NC", "SC"):
        raise AndroidManagerError(f"Blocked IP region {reg!r} outside Carolinas (NC/SC)")


def cmd_verify_lock(
    client: AitownDevicesClient,
    *,
    channel_number: int,
    probe: Mapping[str, Any],
    instances_dir: Path | None = None,
    power_state: str | None = None,
) -> dict[str, Any]:
    obs_ip = str(probe.get("observedIp") or "").strip()
    if not obs_ip:
        raise AndroidManagerError("Missing observedIp in probe payload")
    lat = float(probe["lat"])
    lng = float(probe["lng"])

    manifest: Mapping[str, Any] | None = None
    seal_doc: Mapping[str, Any] | None = None
    if instances_dir is not None:
        ch_dir = instances_dir / f"ch{int(channel_number):04d}"
        m_path = ch_dir / "device-manifest.json"
        s_path = ch_dir / "gmail-origin-seal.json"
        if s_path.is_file():
            seal_doc = json.loads(s_path.read_text(encoding="utf-8"))
        if m_path.is_file():
            manifest = json.loads(m_path.read_text(encoding="utf-8"))
            evaluate_local_probe(manifest, probe, seal=seal_doc)

    dev_id = str(
        probe.get("deviceId")
        or (manifest.get("deviceId") if manifest else f"and-ch{int(channel_number):04d}")
    )

    res = client.request(
        "POST",
        "/admin-api/devices/heartbeat",
        payload={
            "channelNumber": int(channel_number),
            "deviceId": dev_id,
            "observedIp": obs_ip,
            "observedAsn": probe.get("observedAsn"),
            "lat": lat,
            "lng": lng,
            "ipRegionState": probe.get("ipRegionState"),
            "timezone": probe.get("timezone", "America/New_York"),
            "powerState": power_state,
        },
    )
    if not res.get("allowed"):
        raise AndroidManagerError(
            f"Session guard blocked ({res.get('status')}): {redact_text(str(res.get('reason')))}"
        )
    return {
        "ok": True,
        "allowed": True,
        "channelNumber": int(channel_number),
        "deviceId": res.get("deviceId", dev_id),
        "status": res.get("status"),
        "maskedObservedIp": mask_ip(obs_ip),
    }


def _list_running_redroid_containers() -> list[str]:
    try:
        proc = subprocess.run(
            ["docker", "ps", "--filter", "name=and-ch", "--format", "{{.Names}}"],
            capture_output=True,
            text=True,
            timeout=10.0,
            check=False,
        )
        if proc.returncode != 0:
            return []
        return [
            line.strip()
            for line in proc.stdout.splitlines()
            if line.strip().startswith("and-ch")
        ]
    except OSError:
        return []


def _inspect_binder_and_tun(
    dev_root: Path | None = None,
    proc_modules: Path | None = None,
    sys_binder: Path | None = None,
) -> dict[str, bool]:
    droot = DEFAULT_DEV_ROOT if dev_root is None else dev_root
    pmods = DEFAULT_PROC_MODULES if proc_modules is None else proc_modules
    sbinder = DEFAULT_SYS_BINDER if sys_binder is None else sys_binder

    tun_present = (droot / "net" / "tun").exists()
    binderfs_dir = droot / "binderfs"
    binderfs_present = binderfs_dir.is_dir() and any(binderfs_dir.iterdir())
    binder_dev_present = any(p.name != "binderfs" for p in droot.glob("binder*")) if droot.is_dir() else False
    module_loaded = sbinder.exists()
    if not module_loaded and pmods.is_file():
        try:
            module_loaded = any(
                line.startswith("binder_linux ")
                for line in pmods.read_text(encoding="utf-8", errors="replace").splitlines()
            )
        except OSError:
            module_loaded = False

    return {
        "tunPresent": tun_present,
        "binderfsPresent": binderfs_present,
        "binderNodePresent": binder_dev_present,
        "binderModuleLoaded": module_loaded,
        "binderReady": binderfs_present or binder_dev_present,
    }


def _verify_redroid_host_devices(dev_root: Path | None = None) -> None:
    state = _inspect_binder_and_tun(dev_root=dev_root)
    if not state["tunPresent"]:
        raise AndroidManagerError(
            "Missing /dev/net/tun on host; run: sudo bash deploy/bootstrap-spark-redroid.sh"
        )
    if not state["binderReady"]:
        raise AndroidManagerError(
            "Missing Android binder device (/dev/binderfs or /dev/binder*); run: sudo bash deploy/bootstrap-spark-redroid.sh"
        )


def cmd_boot(
    *,
    channel_number: int,
    instances_dir: Path,
    max_running: int = 4,
    apply: bool = False,
    runner_fn: Any | None = None,
    client: AitownDevicesClient | None = None,
) -> dict[str, Any]:
    inst_dir = instances_dir / f"ch{int(channel_number):04d}"
    manifest_path = inst_dir / "device-manifest.json"
    compose_path = inst_dir / "docker-compose.redroid.yml"
    if not manifest_path.is_file() or not compose_path.is_file():
        raise AndroidManagerError(
            f"Instance ch{int(channel_number):04d} not provisioned; run 'provision' first"
        )
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not manifest.get("stickyIpCidr") and not manifest.get("pinnedExitIp") and client is not None:
        cmd_provision(
            client,
            channel_number=int(channel_number),
            instances_dir=instances_dir,
        )
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    if not manifest.get("stickyIpCidr") and not manifest.get("pinnedExitIp"):
        raise AndroidManagerError(
            "Fail-closed kill-switch: configure stickyIpCidr or pinnedExitIp before booting Android"
        )

    seal_path = inst_dir / "gmail-origin-seal.json"
    if seal_path.is_file():
        seal_doc = json.loads(seal_path.read_text(encoding="utf-8"))
        seal_cidr = str(seal_doc.get("signupStickyCidr") or "")
        if seal_cidr and str(manifest.get("stickyIpCidr") or "") != seal_cidr:
            raise AndroidManagerError(
                f"Immutable Origin Seal (P8): refusing to boot {manifest.get('deviceId')} on subnet {manifest.get('stickyIpCidr')!r} (sealed to {seal_cidr})"
            )

    dev_id = str(manifest["deviceId"])
    running = _list_running_redroid_containers() if runner_fn is None else []
    if dev_id not in running and len(running) >= int(max_running):
        raise AndroidManagerError(
            f"RAM slot cap reached ({len(running)}/{max_running} active Redroid phones); hibernate an idle channel first"
        )

    cmd = ["docker", "compose", "-f", str(compose_path), "up", "-d"]
    if not apply:
        return {
            "ok": True,
            "applied": False,
            "deviceId": dev_id,
            "instanceDir": str(inst_dir),
            "stickyLock": manifest.get("stickyIpCidr") or mask_ip(manifest.get("pinnedExitIp")),
            "plannedCommand": cmd,
        }

    if runner_fn is not None:
        runner_fn(cmd, inst_dir)
    else:
        _verify_redroid_host_devices()
        if str(manifest.get("egressMode") or "") == "lte_modem_netns":
            candidates = [
                os.environ.get("PF_MODEM_IFACE", "").strip(),
                str(manifest.get("modemSlot") or "").strip(),
                "wwan0",
            ]
            host_if = next(
                (c for c in candidates if c and (Path("/sys/class/net") / c).exists()),
                None,
            )
            if host_if:
                ng_up = subprocess.run(
                    ["docker", "compose", "-f", str(compose_path), "up", "-d", "netguard"],
                    cwd=str(inst_dir),
                    capture_output=True,
                    text=True,
                    timeout=60.0,
                    check=False,
                )
                if ng_up.returncode == 0:
                    pid_proc = subprocess.run(
                        ["docker", "inspect", "-f", "{{.State.Pid}}", f"netguard-{dev_id}"],
                        cwd=str(inst_dir),
                        capture_output=True,
                        text=True,
                        timeout=15.0,
                        check=False,
                    )
                    pid_str = (pid_proc.stdout or "").strip()
                    if pid_proc.returncode == 0 and pid_str.isdigit() and int(pid_str) > 0:
                        move_proc = subprocess.run(
                            ["ip", "link", "set", host_if, "netns", pid_str, "name", "wwan0"],
                            cwd=str(inst_dir),
                            capture_output=True,
                            text=True,
                            timeout=15.0,
                            check=False,
                        )
                        if move_proc.returncode != 0:
                            raise AndroidManagerError(
                                f"Failed to attach LTE modem {host_if} to netguard-{dev_id}: {redact_text(move_proc.stderr or move_proc.stdout)}"
                            )
        proc = subprocess.run(cmd, cwd=str(inst_dir), capture_output=True, text=True, timeout=120.0, check=False)
        if proc.returncode != 0:
            raise AndroidManagerError(f"Redroid boot failed: {redact_text(proc.stderr or proc.stdout)}")

    if client is not None:
        client.request(
            "POST",
            "/admin-api/devices/power",
            payload={"channelNumber": int(channel_number), "powerState": "booted"},
        )

    return {
        "ok": True,
        "applied": True,
        "deviceId": dev_id,
        "powerState": "booted",
        "adbTarget": f"127.0.0.1:{manifest.get('adbPort')}",
    }


def cmd_hibernate(
    *,
    channel_number: int,
    instances_dir: Path,
    apply: bool = False,
    runner_fn: Any | None = None,
    client: AitownDevicesClient | None = None,
) -> dict[str, Any]:
    inst_dir = instances_dir / f"ch{int(channel_number):04d}"
    compose_path = inst_dir / "docker-compose.redroid.yml"
    data_dir = inst_dir / "data"
    if not compose_path.is_file():
        raise AndroidManagerError(f"Instance ch{int(channel_number):04d} not found")

    cmd = ["docker", "compose", "-f", str(compose_path), "stop"]
    if apply:
        if runner_fn is not None:
            runner_fn(cmd, inst_dir)
        else:
            proc = subprocess.run(cmd, cwd=str(inst_dir), capture_output=True, text=True, timeout=60.0, check=False)
            if proc.returncode != 0:
                raise AndroidManagerError(f"Hibernate failed: {redact_text(proc.stderr or proc.stdout)}")
        if client is not None:
            client.request(
                "POST",
                "/admin-api/devices/power",
                payload={"channelNumber": int(channel_number), "powerState": "hibernated"},
            )

    return {
        "ok": True,
        "applied": bool(apply),
        "channelNumber": int(channel_number),
        "powerState": "hibernated",
        "dataPreserved": data_dir.is_dir(),
    }


def _verify_jpeg_exif_bytes(raw: bytes) -> None:
    if len(raw) < 32 or raw[:2] != b"\xff\xd8" or raw[-2:] != b"\xff\xd9":
        raise AndroidManagerError("Invalid camera-roll JPEG framing (missing SOI/EOI)")
    if b"Exif\x00\x00" not in raw[:128]:
        raise AndroidManagerError("Camera-roll JPEG missing binary Exif APP1 header")


def _run_adb_cmd(
    argv: list[str],
    *,
    adb_runner: Any | None = None,
    tolerate_error: bool = False,
) -> str:
    if adb_runner is not None:
        out = adb_runner(argv)
        return str(out or "")
    proc = subprocess.run(argv, capture_output=True, text=True, timeout=45.0, check=False)
    if proc.returncode != 0 and not tolerate_error:
        raise AndroidManagerError(
            f"ADB command failed ({' '.join(argv[:4])}): {redact_text(proc.stderr or proc.stdout)}"
        )
    return proc.stdout or ""


def cmd_sync_phone(
    client: AitownDevicesClient,
    *,
    channel_number: int,
    instances_dir: Path,
    photo_count: int = 4,
    calendar_days: int = 7,
    apply: bool = False,
    adb_bin: str = "adb",
    adb_runner: Any | None = None,
) -> dict[str, Any]:
    ch_num = int(channel_number)
    ch_pad = f"ch{ch_num:04d}"
    inst_dir = instances_dir / ch_pad
    manifest_path = inst_dir / "device-manifest.json"
    if not manifest_path.is_file():
        raise AndroidManagerError(f"Instance {ch_pad} not provisioned; run 'provision' first")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    sync_state_path = inst_dir / "sync-state.json"
    prev_sync_state: dict[str, Any] = {}
    if sync_state_path.is_file():
        try:
            loaded = json.loads(sync_state_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                prev_sync_state = loaded
        except json.JSONDecodeError:
            prev_sync_state = {}

    dev_id = str(manifest.get("deviceId") or f"and-{ch_pad}")
    adb_port = int(manifest.get("adbPort") or (16_000 + ch_num))
    adb_target = f"127.0.0.1:{adb_port}"
    timezone_val = str(manifest.get("timezone") or "America/New_York").strip()
    if not re.match(r"^[A-Za-z0-9_./+-]{2,64}$", timezone_val):
        raise AndroidManagerError(f"Unsafe timezone value {timezone_val!r}")

    android_id = str(manifest.get("androidId") or prev_sync_state.get("androidId") or "").strip()
    if android_id and not re.match(r"^[0-9a-fA-F]{16}$", android_id):
        raise AndroidManagerError(f"Invalid 16-hex androidId in manifest for {ch_pad}")

    geo_lock = manifest.get("geoLock") or {}
    hub_slug = str(geo_lock.get("hubSlug") or "").strip().lower()

    loc_data = client.request(
        "GET",
        "/admin-api/location-history",
        params={"ch": ch_num, "days": 1},
    )
    live_fix = loc_data.get("liveFix") or {}
    if "lat" not in live_fix or "lng" not in live_fix:
        raise AndroidManagerError(f"Missing liveFix coordinates for {ch_pad}")
    lat = round(float(live_fix["lat"]), 6)
    lng = round(float(live_fix["lng"]), 6)
    eff_hub = hub_slug or str(loc_data.get("hubSlug") or "").strip().lower()
    if eff_hub:
        validate_carolinas_geo_lock(eff_hub, lat, lng)
    elif abs(lat) < 1e-5 and abs(lng) < 1e-5:
        raise AndroidManagerError("Refusing (0, 0) Null Island coordinate")

    seal_path = inst_dir / "gmail-origin-seal.json"
    if seal_path.is_file():
        seal_doc = json.loads(seal_path.read_text(encoding="utf-8"))
        if seal_doc.get("signupHomeLat") is not None and seal_doc.get("signupHomeLng") is not None:
            dist_home = haversine_meters(
                float(seal_doc["signupHomeLat"]),
                float(seal_doc["signupHomeLng"]),
                lat,
                lng,
            )
            if dist_home > MAX_LIFETIME_ACCESS_RADIUS_M:
                raise AndroidManagerError(
                    f"Immutable Origin Seal (L6): sync-phone refused GPS {dist_home / 1000.0:.1f}km from signup home (>25km cap)"
                )

    acc = max(3.0, float(live_fix.get("accuracyM") or 5.0))
    speed_mps = float(live_fix.get("speedMps") or 0.0)
    bearing_deg = float(live_fix.get("bearingDeg") or 0.0)
    place_name = str(live_fix.get("placeName") or "") or None
    address = str(live_fix.get("address") or "") or None

    photo_manifest = client.request(
        "GET",
        "/admin-api/photos/manifest",
        params={"ch": ch_num, "count": int(photo_count)},
    )
    shots = photo_manifest.get("shots") or []
    staged_photos: list[tuple[str, bytes, dict[str, Any]]] = []
    for shot in shots:
        idx = int(shot.get("index", len(staged_photos)))
        s_lat = round(float(shot["lat"]), 6)
        s_lng = round(float(shot["lng"]), 6)
        if eff_hub:
            validate_carolinas_geo_lock(eff_hub, s_lat, s_lng)
        fname = re.sub(r"[^A-Za-z0-9_.-]", "_", str(shot.get("filename") or f"IMG_{idx}.jpg"))
        jpg_bytes = client.request_bytes(
            "GET",
            "/admin-api/photos/jpeg",
            params={"ch": ch_num, "index": idx},
        )
        _verify_jpeg_exif_bytes(jpg_bytes)
        staged_photos.append(
            (
                fname,
                jpg_bytes,
                {
                    "filename": fname,
                    "bytes": len(jpg_bytes),
                    "lat": s_lat,
                    "lng": s_lng,
                    "placeName": shot.get("placeName"),
                },
            )
        )

    ics_text = client.request_text(
        "GET",
        "/admin-api/calendar/ics",
        params={"ch": ch_num, "days": int(calendar_days)},
    )
    if "BEGIN:VCALENDAR" not in ics_text or "END:VCALENDAR" not in ics_text:
        raise AndroidManagerError("Invalid RFC 5545 iCalendar payload")
    event_count = ics_text.count("BEGIN:VEVENT")
    remote_ics = f"/sdcard/Download/{ch_pad}.ics"

    media_dir = inst_dir / "sync-media"
    local_ics_path = media_dir / f"{ch_pad}.ics"

    planned_cmds: list[list[str]] = [
        [adb_bin, "connect", adb_target],
        [adb_bin, "-s", adb_target, "wait-for-device"],
    ]
    if android_id:
        planned_cmds.append(
            [adb_bin, "-s", adb_target, "shell", "settings", "put", "secure", "android_id", android_id]
        )
        planned_cmds.append(
            [adb_bin, "-s", adb_target, "shell", "settings", "get", "secure", "android_id"]
        )
    planned_cmds.extend(
        [
            [adb_bin, "-s", adb_target, "shell", "setprop", "persist.sys.timezone", timezone_val],
            [adb_bin, "-s", adb_target, "shell", "getprop", "persist.sys.timezone"],
            [adb_bin, "-s", adb_target, "shell", "appops", "set", "--uid", "2000", "android:mock_location", "allow"],
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "cmd",
                "location",
                "providers",
                "add-test-provider",
                "gps",
                "--supportsSpeed",
                "--supportsBearing",
            ],
            [adb_bin, "-s", adb_target, "shell", "cmd", "location", "providers", "set-test-provider-enabled", "gps", "true"],
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "cmd",
                "location",
                "providers",
                "set-test-provider-location",
                "gps",
                "--location",
                f"{lat:.6f},{lng:.6f}",
                "--accuracy",
                f"{acc:.1f}",
            ],
            [adb_bin, "-s", adb_target, "shell", "mkdir", "-p", "/sdcard/DCIM/Camera", "/sdcard/Download"],
        ]
    )
    for fname, _, _ in staged_photos:
        local_jpg = media_dir / fname
        remote_jpg = f"/sdcard/DCIM/Camera/{fname}"
        planned_cmds.append([adb_bin, "-s", adb_target, "push", str(local_jpg), remote_jpg])
        planned_cmds.append(
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "content",
                "call",
                "--uri",
                "content://media",
                "--method",
                "scan_file",
                "--arg",
                remote_jpg,
            ]
        )
        planned_cmds.append(
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "am",
                "broadcast",
                "-a",
                "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
                "-d",
                f"file://{remote_jpg}",
            ]
        )
    planned_cmds.append([adb_bin, "-s", adb_target, "push", str(local_ics_path), remote_ics])

    photo_summaries = [meta for _, _, meta in staged_photos]
    if not apply:
        return {
            "ok": True,
            "applied": False,
            "channelNumber": ch_num,
            "deviceId": dev_id,
            "adbTarget": adb_target,
            "androidId": android_id or None,
            "timezone": timezone_val,
            "liveGps": {
                "lat": lat,
                "lng": lng,
                "accuracyM": round(acc, 1),
                "placeName": place_name,
            },
            "photoCount": len(photo_summaries),
            "photos": photo_summaries,
            "calendar": {
                "remotePath": remote_ics,
                "eventCount": event_count,
                "bytes": len(ics_text.encode("utf-8")),
            },
            "plannedAdbCommands": planned_cmds,
        }

    media_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(media_dir, 0o700)
    for fname, jpg_bytes, _ in staged_photos:
        jpg_path = media_dir / fname
        jpg_path.write_bytes(jpg_bytes)
        os.chmod(jpg_path, 0o600)
    local_ics_path.write_text(ics_text, encoding="utf-8")
    os.chmod(local_ics_path, 0o600)

    conn_out = _run_adb_cmd([adb_bin, "connect", adb_target], adb_runner=adb_runner)
    if any(err_tok in conn_out.lower() for err_tok in ("failed to connect", "cannot connect", "unable to connect")):
        raise AndroidManagerError(f"ADB failed to connect to {adb_target}: {redact_text(conn_out)}")
    _run_adb_cmd([adb_bin, "-s", adb_target, "wait-for-device"], adb_runner=adb_runner)

    if android_id:
        _run_adb_cmd(
            [adb_bin, "-s", adb_target, "shell", "settings", "put", "secure", "android_id", android_id],
            adb_runner=adb_runner,
        )
        got_aid = _run_adb_cmd(
            [adb_bin, "-s", adb_target, "shell", "settings", "get", "secure", "android_id"],
            adb_runner=adb_runner,
        ).strip()
        if got_aid.lower() != android_id.lower():
            raise AndroidManagerError(
                f"ADB android_id verification failed on {ch_pad}: expected {android_id}, got {got_aid!r}"
            )

    _run_adb_cmd(
        [adb_bin, "-s", adb_target, "shell", "setprop", "persist.sys.timezone", timezone_val],
        adb_runner=adb_runner,
    )
    got_tz = _run_adb_cmd(
        [adb_bin, "-s", adb_target, "shell", "getprop", "persist.sys.timezone"],
        adb_runner=adb_runner,
    ).strip()
    if got_tz != timezone_val:
        raise AndroidManagerError(
            f"ADB timezone verification failed on {ch_pad}: expected {timezone_val}, got {got_tz!r}"
        )

    _run_adb_cmd(
        [adb_bin, "-s", adb_target, "shell", "appops", "set", "--uid", "2000", "android:mock_location", "allow"],
        adb_runner=adb_runner,
    )
    _run_adb_cmd(
        [
            adb_bin,
            "-s",
            adb_target,
            "shell",
            "cmd",
            "location",
            "providers",
            "add-test-provider",
            "gps",
            "--supportsSpeed",
            "--supportsBearing",
        ],
        adb_runner=adb_runner,
        tolerate_error=True,
    )
    _run_adb_cmd(
        [adb_bin, "-s", adb_target, "shell", "cmd", "location", "providers", "set-test-provider-enabled", "gps", "true"],
        adb_runner=adb_runner,
    )
    _run_adb_cmd(
        [
            adb_bin,
            "-s",
            adb_target,
            "shell",
            "cmd",
            "location",
            "providers",
            "set-test-provider-location",
            "gps",
            "--location",
            f"{lat:.6f},{lng:.6f}",
            "--accuracy",
            f"{acc:.1f}",
        ],
        adb_runner=adb_runner,
    )

    fix_payload: dict[str, Any] = {
        "channelNumber": ch_num,
        "lat": lat,
        "lng": lng,
        "accuracyM": round(acc, 1),
        "speedMps": round(speed_mps, 2),
        "bearingDeg": round(bearing_deg, 1),
        "source": "phone_farm_gps",
        "deviceId": dev_id,
    }
    if place_name:
        fix_payload["placeName"] = place_name
    if address:
        fix_payload["address"] = address
    fix_res = client.request("POST", "/admin-api/location-history/fix", payload=fix_payload)

    _run_adb_cmd(
        [adb_bin, "-s", adb_target, "shell", "mkdir", "-p", "/sdcard/DCIM/Camera", "/sdcard/Download"],
        adb_runner=adb_runner,
    )
    for fname, _, _ in staged_photos:
        local_jpg = media_dir / fname
        remote_jpg = f"/sdcard/DCIM/Camera/{fname}"
        _run_adb_cmd([adb_bin, "-s", adb_target, "push", str(local_jpg), remote_jpg], adb_runner=adb_runner)
        _run_adb_cmd(
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "content",
                "call",
                "--uri",
                "content://media",
                "--method",
                "scan_file",
                "--arg",
                remote_jpg,
            ],
            adb_runner=adb_runner,
            tolerate_error=True,
        )
        _run_adb_cmd(
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "am",
                "broadcast",
                "-a",
                "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
                "-d",
                f"file://{remote_jpg}",
            ],
            adb_runner=adb_runner,
            tolerate_error=True,
        )

    _run_adb_cmd([adb_bin, "-s", adb_target, "push", str(local_ics_path), remote_ics], adb_runner=adb_runner)

    synced_at = datetime.now(timezone.utc).isoformat()
    next_sync_state = {
        **prev_sync_state,
        "channelNumber": ch_num,
        "deviceId": dev_id,
        "adbTarget": adb_target,
        "androidId": android_id or None,
        "timezone": timezone_val,
        "liveLat": lat,
        "liveLng": lng,
        "placeName": place_name,
        "photoCount": len(photo_summaries),
        "photos": [p["filename"] for p in photo_summaries],
        "calendarPath": remote_ics,
        "calendarEvents": event_count,
        "lastSyncedAt": synced_at,
    }
    sync_state_path.write_text(json.dumps(next_sync_state, indent=2) + "\n", encoding="utf-8")
    os.chmod(sync_state_path, 0o600)

    return {
        "ok": True,
        "applied": True,
        "channelNumber": ch_num,
        "deviceId": dev_id,
        "adbTarget": adb_target,
        "androidId": android_id or None,
        "timezone": timezone_val,
        "liveGps": {
            "lat": lat,
            "lng": lng,
            "accuracyM": round(acc, 1),
            "placeName": place_name,
        },
        "gpsFixRecorded": {
            "channelNumber": fix_res.get("channelNumber", ch_num),
            "placeName": fix_res.get("placeName", place_name),
        },
        "photoCount": len(photo_summaries),
        "photos": photo_summaries,
        "calendar": {
            "remotePath": remote_ics,
            "eventCount": event_count,
            "bytes": len(ics_text.encode("utf-8")),
        },
        "syncStatePath": str(sync_state_path),
        "lastSyncedAt": synced_at,
    }


def cmd_prepare_gmail_signup(
    client: AitownDevicesClient,
    *,
    channel_number: int,
    instances_dir: Path,
    probe: Mapping[str, Any] | None = None,
    apply: bool = False,
    adb_bin: str = "adb",
    adb_runner: Any | None = None,
) -> dict[str, Any]:
    ch_num = int(channel_number)
    ch_pad = f"ch{ch_num:04d}"
    inst_dir = instances_dir / ch_pad
    manifest_path = inst_dir / "device-manifest.json"
    if not manifest_path.is_file() and apply:
        cmd_provision(client, channel_number=ch_num, instances_dir=instances_dir)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.is_file() else {}

    plan = client.request("GET", "/admin-api/gmail-signup/plan", params={"ch": ch_num})
    if plan.get("sealed"):
        raise AndroidManagerError(
            f"Immutable Origin Seal: CH {ch_num:04d} already has a home-sealed Gmail ({plan['sealed'].get('email')})"
        )

    profile = plan.get("profile") or {}
    hub_slug = str(profile.get("hubSlug") or "").strip().lower()
    home_lat = float(profile["homeLat"])
    home_lng = float(profile["homeLng"])
    signup_lat = round(float(profile["signupLat"]), 6)
    signup_lng = round(float(profile["signupLng"]), 6)
    validate_carolinas_geo_lock(hub_slug, signup_lat, signup_lng)
    dist_home = haversine_meters(home_lat, home_lng, signup_lat, signup_lng)
    if dist_home > HOME_SIGNUP_MAX_RADIUS_M:
        raise AndroidManagerError(
            f"Home-Origin Law: signup coordinate is {dist_home:.1f}m from character home (> {HOME_SIGNUP_MAX_RADIUS_M:.0f}m)"
        )

    if apply and probe and (probe.get("observedIp") or probe.get("proxyEndpoint")):
        prep_payload: dict[str, Any] = {
            "channelNumber": ch_num,
            "lat": signup_lat,
            "lng": signup_lng,
        }
        if probe.get("observedIp"):
            obs_ip = str(probe["observedIp"]).strip()
            validate_public_exit_ip(obs_ip)
            prep_payload["observedIp"] = obs_ip
        for key in ("proxyEndpoint", "observedAsn", "ipRegionState", "timezone"):
            if probe.get(key):
                prep_payload[key] = str(probe[key]).strip()
        client.request("POST", "/admin-api/gmail-signup/prepare", payload=prep_payload)
        plan = client.request("GET", "/admin-api/gmail-signup/plan", params={"ch": ch_num})
        cmd_provision(client, channel_number=ch_num, instances_dir=instances_dir)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    prepared_info = plan.get("prepared")
    dev_id = str(manifest.get("deviceId") or profile.get("deviceId") or f"and-{ch_pad}")
    adb_port = int(manifest.get("adbPort") or (16_000 + ch_num))
    adb_target = f"127.0.0.1:{adb_port}"
    android_id = str(manifest.get("androidId") or "").strip()
    if android_id and not re.match(r"^[0-9a-fA-F]{16}$", android_id):
        raise AndroidManagerError(f"Invalid 16-hex androidId in manifest for {ch_pad}")

    dossier_path = inst_dir / "gmail-signup-dossier.json"
    planned_cmds: list[list[str]] = [
        [adb_bin, "connect", adb_target],
        [adb_bin, "-s", adb_target, "wait-for-device"],
    ]
    if android_id:
        planned_cmds.append(
            [adb_bin, "-s", adb_target, "shell", "settings", "put", "secure", "android_id", android_id]
        )
        planned_cmds.append(
            [adb_bin, "-s", adb_target, "shell", "settings", "get", "secure", "android_id"]
        )
    planned_cmds.extend(
        [
            [adb_bin, "-s", adb_target, "shell", "setprop", "persist.sys.timezone", "America/New_York"],
            [adb_bin, "-s", adb_target, "shell", "getprop", "persist.sys.timezone"],
            [adb_bin, "-s", adb_target, "shell", "settings", "put", "global", "wifi_on", "1"],
            [adb_bin, "-s", adb_target, "shell", "appops", "set", "--uid", "2000", "android:mock_location", "allow"],
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "cmd",
                "location",
                "providers",
                "add-test-provider",
                "gps",
                "--supportsSpeed",
                "--supportsBearing",
            ],
            [adb_bin, "-s", adb_target, "shell", "cmd", "location", "providers", "set-test-provider-enabled", "gps", "true"],
            [
                adb_bin,
                "-s",
                adb_target,
                "shell",
                "cmd",
                "location",
                "providers",
                "set-test-provider-location",
                "gps",
                "--location",
                f"{signup_lat:.6f},{signup_lng:.6f}",
                "--accuracy",
                "4.5",
            ],
            [adb_bin, "-s", adb_target, "shell", "am", "start", "-a", "android.settings.ADD_ACCOUNT_SETTINGS"],
        ]
    )

    if not apply:
        return {
            "ok": True,
            "applied": False,
            "prepared": bool(prepared_info),
            "channelNumber": ch_num,
            "characterName": plan.get("characterName"),
            "deviceId": dev_id,
            "dossierPath": str(dossier_path),
            "signupGps": {
                "lat": signup_lat,
                "lng": signup_lng,
                "distanceFromHomeM": round(dist_home, 1),
                "homeAddress": profile.get("homeAddress"),
            },
            "candidateEmails": profile.get("candidateEmails") or [],
            "plannedAdbCommands": planned_cmds,
        }

    if not prepared_info:
        raise AndroidManagerError(
            f"Refusing handset signup launch for {ch_pad}: prepare & lock home origin first (--probe-file, PF_OBSERVED_IP, or UI Prepare button)"
        )

    dossier_doc = {
        "channelNumber": ch_num,
        "characterName": plan.get("characterName"),
        "deviceId": dev_id,
        "handsetMarketingName": profile.get("handsetMarketingName"),
        "birthDate": profile.get("birthDate"),
        "homeAddress": profile.get("homeAddress"),
        "homeLat": home_lat,
        "homeLng": home_lng,
        "signupLat": signup_lat,
        "signupLng": signup_lng,
        "distanceFromHomeM": round(dist_home, 1),
        "timezone": "America/New_York",
        "maskedWifiBssid": profile.get("maskedWifiBssid"),
        "candidateEmails": profile.get("candidateEmails") or [],
        "maskedRecoveryPhone": profile.get("maskedRecoveryPhone"),
        "prepared": prepared_info,
        "operatorSteps": profile.get("operatorSteps") or [],
    }
    dossier_path.write_text(json.dumps(dossier_doc, indent=2) + "\n", encoding="utf-8")
    os.chmod(dossier_path, 0o600)

    for cmd in planned_cmds:
        joined = " ".join(cmd)
        tolerate = "add-test-provider" in joined
        out = _run_adb_cmd(cmd, adb_runner=adb_runner, tolerate_error=tolerate)
        if cmd[1] == "connect" and any(
            tok in out.lower() for tok in ("failed to connect", "cannot connect", "unable to connect")
        ):
            raise AndroidManagerError(f"ADB failed to connect to {adb_target}: {redact_text(out)}")
        if "settings get secure android_id" in joined and android_id:
            if out.strip().lower() != android_id.lower():
                raise AndroidManagerError(
                    f"ADB android_id verification failed on {ch_pad}: expected {android_id}, got {out.strip()!r}"
                )
        if "getprop persist.sys.timezone" in joined:
            if out.strip() != "America/New_York":
                raise AndroidManagerError(
                    f"ADB timezone verification failed on {ch_pad}: expected America/New_York, got {out.strip()!r}"
                )

    client.request(
        "POST",
        "/admin-api/location-history/fix",
        payload={
            "channelNumber": ch_num,
            "lat": signup_lat,
            "lng": signup_lng,
            "accuracyM": 4.5,
            "speedMps": 0.0,
            "bearingDeg": 0.0,
            "placeName": str(profile.get("homeAddress") or "Home"),
            "address": str(profile.get("homeAddress") or ""),
            "source": "home_gmail_signup",
            "deviceId": dev_id,
        },
    )

    return {
        "ok": True,
        "applied": True,
        "prepared": True,
        "channelNumber": ch_num,
        "characterName": plan.get("characterName"),
        "deviceId": dev_id,
        "adbTarget": adb_target,
        "dossierPath": str(dossier_path),
        "signupGps": {
            "lat": signup_lat,
            "lng": signup_lng,
            "distanceFromHomeM": round(dist_home, 1),
            "homeAddress": profile.get("homeAddress"),
        },
    }


def cmd_seal_gmail_signup(
    client: AitownDevicesClient,
    *,
    channel_number: int,
    instances_dir: Path,
    credentials: Mapping[str, Any],
) -> dict[str, Any]:
    if not isinstance(credentials, Mapping):
        raise AndroidManagerError("Gmail signup seal payload must be a JSON object")
    ch_num = int(channel_number)
    ch_pad = f"ch{ch_num:04d}"
    email = str(credentials.get("email") or "").strip()
    if not email or "@" not in email:
        raise AndroidManagerError("Gmail signup seal payload requires a valid 'email' field")

    payload: dict[str, Any] = {
        "channelNumber": ch_num,
        "email": email,
    }
    if credentials.get("observedIp"):
        obs_ip = str(credentials["observedIp"]).strip()
        validate_public_exit_ip(obs_ip)
        payload["observedIp"] = obs_ip

    for key in (
        "password",
        "appPassword",
        "totpSecret",
        "recoveryEmail",
        "recoveryPhone",
        "oauthRefreshToken",
        "proxyEndpoint",
        "observedAsn",
        "ipRegionState",
        "timezone",
        "notes",
    ):
        if credentials.get(key) is not None:
            payload[key] = str(credentials[key])
    for num_key in ("lat", "lng"):
        if credentials.get(num_key) is not None:
            payload[num_key] = float(credentials[num_key])
    if "verifyLive" in credentials and isinstance(credentials["verifyLive"], bool):
        payload["verifyLive"] = credentials["verifyLive"]

    res = client.request("POST", "/admin-api/gmail-signup/complete", payload=payload)
    gmail = res.get("gmail") or {}
    if str(gmail.get("signupState") or "") != "sealed":
        raise AndroidManagerError("Server did not return a sealed Gmail record")

    inst_dir = instances_dir / ch_pad
    instances_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(instances_dir, 0o700)
    inst_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(inst_dir, 0o700)

    seal_path = inst_dir / "gmail-origin-seal.json"
    seal_doc = {
        "channelNumber": ch_num,
        "characterName": res.get("characterName"),
        "email": gmail.get("email"),
        "signupState": "sealed",
        "signupDeviceId": gmail.get("signupDeviceId"),
        "signupHomeAddress": gmail.get("signupHomeAddress"),
        "signupHomeLat": gmail.get("signupHomeLat"),
        "signupHomeLng": gmail.get("signupHomeLng"),
        "signupHubSlug": gmail.get("signupHubSlug"),
        "signupRegionState": gmail.get("signupRegionState"),
        "signupTimezone": gmail.get("signupTimezone", "America/New_York"),
        "signupStickyCidr": gmail.get("signupStickyCidr"),
        "maskedSignupExitIp": gmail.get("maskedSignupExitIp"),
        "signupAsn": gmail.get("signupAsn"),
        "sealedAt": datetime.now(timezone.utc).isoformat(),
    }
    seal_path.write_text(json.dumps(seal_doc, indent=2) + "\n", encoding="utf-8")
    os.chmod(seal_path, 0o600)

    return {
        "ok": True,
        "channelNumber": ch_num,
        "characterName": res.get("characterName"),
        "email": gmail.get("email"),
        "signupState": "sealed",
        "signupDeviceId": gmail.get("signupDeviceId"),
        "signupStickyCidr": gmail.get("signupStickyCidr"),
        "maskedSignupExitIp": gmail.get("maskedSignupExitIp"),
        "sealPath": str(seal_path),
        "liveVerification": res.get("liveVerification"),
    }


def cmd_doctor(
    *,
    base_url: str,
    token_file: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    env = os.environ if environ is None else environ
    remediations: list[str] = []

    arch = platform.machine()
    arch_ok = arch in ("aarch64", "arm64")
    if not arch_ok:
        remediations.append(f"Host architecture is {arch!r}; Redroid ARM64 requires aarch64 (spark).")

    kern = _inspect_binder_and_tun()
    binder_ok = kern["binderReady"]
    if not binder_ok:
        remediations.append(
            "Load binder_linux and mount /dev/binderfs: sudo bash deploy/bootstrap-spark-redroid.sh"
        )
    tun_ok = kern["tunPresent"]
    if not tun_ok:
        remediations.append(
            "Enable /dev/net/tun: sudo modprobe tun && sudo bash deploy/bootstrap-spark-redroid.sh"
        )

    docker_bin = shutil.which("docker")
    compose_ok = False
    if docker_bin:
        try:
            proc = subprocess.run(
                [docker_bin, "compose", "version"],
                capture_output=True,
                text=True,
                timeout=8.0,
                check=False,
            )
            compose_ok = proc.returncode == 0
        except OSError:
            compose_ok = False
    docker_ok = bool(docker_bin and compose_ok)
    if not docker_ok:
        remediations.append("Install Docker Engine and docker-compose-plugin.")

    adb_bin = shutil.which("adb")
    adb_ok = bool(adb_bin)
    if not adb_ok:
        remediations.append(
            "Install adb in PATH: sudo apt-get install -y adb (or sudo bash deploy/bootstrap-spark-redroid.sh)"
        )

    gammu_bin = shutil.which("gammu")
    gammu_smsd_bin = shutil.which("gammu-smsd")
    gammu_ok = bool(gammu_bin and gammu_smsd_bin)
    if not gammu_ok:
        remediations.append(
            "Install Gammu SMS tools: sudo apt-get install -y gammu gammu-smsd (or sudo bash deploy/bootstrap-spark-redroid.sh)"
        )

    token_ok = False
    token_source = "missing"
    try:
        _ = load_admin_token(token_file, environ=env)
        token_ok = True
        if token_file:
            token_source = "token_file"
        elif env.get("AITOWN_ADMIN_TOKEN") or env.get("ADMIN_TOKEN"):
            token_source = "env"
        else:
            token_source = "default_file_0600"
    except AndroidManagerError as exc:
        remediations.append(redact_text(str(exc)))

    health_ok = False
    health_detail = "unprobed"
    try:
        clean_base = validate_base_url(base_url)
        req = urllib.request.Request(
            f"{clean_base}/admin-api/health",
            headers={"Accept": "application/json", "User-Agent": "phone-farm-android-doctor/1.0"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=6.0) as resp:
            data = json.loads(resp.read().decode("utf-8") or "{}")
            health_ok = bool(data.get("ok"))
            health_detail = str(data.get("service") or "ok")
    except Exception as exc:
        health_detail = redact_text(str(exc))

    redroid_ready = arch_ok and binder_ok and tun_ok and docker_ok and adb_ok
    all_ready = redroid_ready and gammu_ok and token_ok and health_ok
    return {
        "ok": True,
        "ready": all_ready,
        "redroidReady": redroid_ready,
        "smsModemReady": gammu_ok,
        "checks": {
            "arch": {"ok": arch_ok, "machine": arch},
            "binder": {
                "ok": binder_ok,
                "moduleLoaded": kern["binderModuleLoaded"],
                "binderfsPresent": kern["binderfsPresent"],
                "binderNodePresent": kern["binderNodePresent"],
            },
            "tun": {"ok": tun_ok, "path": str(DEFAULT_DEV_ROOT / "net" / "tun")},
            "docker": {"ok": docker_ok, "dockerInPath": bool(docker_bin), "composeAvailable": compose_ok},
            "adb": {"ok": adb_ok, "inPath": adb_ok},
            "gammu": {
                "ok": gammu_ok,
                "gammuInPath": bool(gammu_bin),
                "gammuSmsdInPath": bool(gammu_smsd_bin),
            },
            "adminToken": {"ok": token_ok, "source": token_source},
            "adminApiHealth": {"ok": health_ok, "detail": health_detail},
        },
        "remediations": remediations,
    }


def cmd_fleet_status(
    client: AitownDevicesClient,
    *,
    instances_dir: Path,
) -> dict[str, Any]:
    overview = client.request("GET", "/admin-api/overview")
    local_dirs = (
        sorted(p.name for p in instances_dir.glob("ch*") if (p / "device-manifest.json").is_file())
        if instances_dir.is_dir()
        else []
    )
    running = _list_running_redroid_containers()
    return {
        "ok": True,
        "aitown": {
            "totalCharacters": overview.get("totalCharacters", 0),
            "androidDevicesConnected": overview.get("androidDevicesConnected", 0),
            "ipGeoLockedCount": overview.get("ipGeoLockedCount", 0),
            "locationHistoryConnected": overview.get("locationHistoryConnected", 0),
            "calendarConnected": overview.get("calendarConnected", 0),
        },
        "sparkHost": {
            "instancesDir": str(instances_dir),
            "provisionedOnDisk": len(local_dirs),
            "runningContainers": len(running),
            "sampleInstances": local_dirs[:10],
        },
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Manage 1:1 per-character Redroid ARM64 phones, SIM bridges, and sticky-IP/geo locks."
    )
    parser.add_argument(
        "--base-url",
        default=os.environ.get("AITOWN_BASE_URL", "https://aitown.tv"),
    )
    parser.add_argument("--token-file", default=None)
    parser.add_argument(
        "--instances-dir",
        default="var/android-instances",
        help="Persistent per-character Android instance directory (default: var/android-instances)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_doc = sub.add_parser("doctor", help="Inspect spark ARM64 Redroid, binder, tun, ADB, Gammu, and token readiness")
    p_doc.add_argument("--json", action="store_true", help="Emit structured JSON readiness report")

    p_prov = sub.add_parser("provision", help="Materialize 1:1 Redroid + kill-switch instance on disk")
    p_prov.add_argument("--channel", dest="channel_number", type=int, required=True)

    p_cfg = sub.add_parser(
        "configure-device",
        help="Configure sticky egress/modem settings on aitown.tv and re-provision instance",
    )
    p_cfg.add_argument("--channel", dest="channel_number", type=int, required=True)
    cfg_src = p_cfg.add_mutually_exclusive_group(required=True)
    cfg_src.add_argument("--config-file", default=None, help="JSON file with device configuration")
    cfg_src.add_argument("--stdin-json", action="store_true", help="Read device configuration JSON from stdin")

    p_pfleet = sub.add_parser(
        "provision-fleet",
        help="Provision multiple 1:1 Redroid instances by --channels range/list and/or --hub",
    )
    p_pfleet.add_argument("--channels", default=None, help="Channel list/ranges, e.g. 1-10,110")
    p_pfleet.add_argument("--hub", default=None, help="Carolinas hub slug, e.g. ballantyne or charleston")
    p_pfleet.add_argument("--limit", type=int, default=50, help="Max hub residents to fetch (default: 50)")
    p_pfleet.add_argument("--all", dest="all_channels", action="store_true", help="Provision all 1,620 channels")
    p_pfleet.add_argument("--workers", type=int, default=1, help="Parallel HTTP worker count (1..24)")

    p_sync = sub.add_parser(
        "sync-phone",
        help="Sync live GPS, EXIF camera-roll stills, and .ics calendar onto a booted Redroid phone via ADB",
    )
    p_sync.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_sync.add_argument("--photo-count", type=int, default=4)
    p_sync.add_argument("--calendar-days", type=int, default=7)
    p_sync.add_argument("--adb-bin", default="adb")
    p_sync.add_argument("--apply", action="store_true")

    p_ver = sub.add_parser("verify-lock", help="Verify sticky IP + Carolinas geo lock and record heartbeat")
    p_ver.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_ver.add_argument("--probe-file", default=None, help="JSON file with observedIp, lat, lng, ipRegionState")
    p_ver.add_argument("--stdin-json", action="store_true")
    p_ver.add_argument("--power-state", default=None)

    p_boot = sub.add_parser("boot", help="Boot character Redroid ARM64 container behind sticky-IP kill-switch")
    p_boot.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_boot.add_argument("--max-running", type=int, default=4)
    p_boot.add_argument("--apply", action="store_true")

    p_hib = sub.add_parser("hibernate", help="Stop Redroid container while preserving /data login state")
    p_hib.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_hib.add_argument("--apply", action="store_true")

    p_gs_prep = sub.add_parser(
        "prepare-gmail-signup",
        help="Lock character handset to home GPS (<=75m) & sticky IP, write signup dossier, and launch Android Add Account screen",
    )
    p_gs_prep.add_argument("--channel", dest="channel_number", type=int, required=True)
    p_gs_prep.add_argument("--probe-file", default=None, help="Optional JSON probe with observedIp, observedAsn, ipRegionState")
    p_gs_prep.add_argument("--stdin-json", action="store_true", help="Read optional probe JSON from stdin")
    p_gs_prep.add_argument("--adb-bin", default="adb")
    p_gs_prep.add_argument("--apply", action="store_true")

    p_gs_seal = sub.add_parser(
        "seal-gmail-signup",
        help="Seal a newly signed-up Gmail account permanently to the character's home origin & handset",
    )
    p_gs_seal.add_argument("--channel", dest="channel_number", type=int, required=True)
    seal_src = p_gs_seal.add_mutually_exclusive_group(required=True)
    seal_src.add_argument("--credentials-file", default=None, help="0600 JSON file with email, appPassword, totpSecret")
    seal_src.add_argument("--stdin-json", action="store_true", help="Read seal credentials JSON from stdin")

    sub.add_parser("fleet-status", help="Report aitown.tv 1,620 phone vault + spark container status")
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
                            "error": f"Refusing {forbidden} on CLI argv; pass file, stdin JSON, or env.",
                        }
                    ),
                    file=sys.stderr,
                )
                return 2

    parser = build_parser()
    args = parser.parse_args(raw_args)
    inst_dir = Path(args.instances_dir)

    try:
        if args.command == "doctor":
            out = cmd_doctor(base_url=args.base_url, token_file=args.token_file)
        elif args.command == "boot":
            opt_client = _load_optional_client(args.base_url, args.token_file)
            out = cmd_boot(
                channel_number=args.channel_number,
                instances_dir=inst_dir,
                max_running=args.max_running,
                apply=bool(args.apply),
                client=opt_client,
            )
        elif args.command == "hibernate":
            opt_client = _load_optional_client(args.base_url, args.token_file)
            out = cmd_hibernate(
                channel_number=args.channel_number,
                instances_dir=inst_dir,
                apply=bool(args.apply),
                client=opt_client,
            )
        else:
            token = load_admin_token(args.token_file)
            client = AitownDevicesClient(args.base_url, token)
            if args.command == "provision":
                out = cmd_provision(
                    client,
                    channel_number=args.channel_number,
                    instances_dir=inst_dir,
                )
            elif args.command == "configure-device":
                if args.config_file:
                    cfg_data = json.loads(Path(args.config_file).read_text(encoding="utf-8"))
                else:
                    cfg_data = json.loads(sys.stdin.read())
                out = cmd_configure_device(
                    client,
                    channel_number=args.channel_number,
                    config=cfg_data,
                    instances_dir=inst_dir,
                )
            elif args.command == "provision-fleet":
                out = cmd_provision_fleet(
                    client,
                    instances_dir=inst_dir,
                    channels_spec=args.channels,
                    hub_slug=args.hub,
                    limit=args.limit,
                    all_channels=bool(args.all_channels),
                    workers=args.workers,
                )
            elif args.command == "sync-phone":
                out = cmd_sync_phone(
                    client,
                    channel_number=args.channel_number,
                    instances_dir=inst_dir,
                    photo_count=args.photo_count,
                    calendar_days=args.calendar_days,
                    apply=bool(args.apply),
                    adb_bin=args.adb_bin,
                )
            elif args.command == "verify-lock":
                if args.probe_file:
                    probe_data = json.loads(Path(args.probe_file).read_text(encoding="utf-8"))
                elif args.stdin_json:
                    probe_data = json.loads(sys.stdin.read())
                else:
                    probe_data = {
                        "observedIp": os.environ.get("PF_OBSERVED_IP", ""),
                        "observedAsn": os.environ.get("PF_OBSERVED_ASN"),
                        "lat": float(os.environ.get("PF_OBSERVED_LAT", "0")),
                        "lng": float(os.environ.get("PF_OBSERVED_LNG", "0")),
                        "ipRegionState": os.environ.get("PF_OBSERVED_STATE"),
                        "timezone": os.environ.get("PF_OBSERVED_TZ", "America/New_York"),
                    }
                out = cmd_verify_lock(
                    client,
                    channel_number=args.channel_number,
                    probe=probe_data,
                    instances_dir=inst_dir,
                    power_state=args.power_state,
                )
            elif args.command == "prepare-gmail-signup":
                prep_probe: Mapping[str, Any] | None = None
                if args.probe_file:
                    p_path = Path(args.probe_file).expanduser()
                    if not p_path.is_file():
                        raise AndroidManagerError(f"Probe file not found: {p_path}")
                    _assert_token_file_0600(p_path)
                    prep_probe = json.loads(p_path.read_text(encoding="utf-8"))
                elif args.stdin_json:
                    prep_probe = json.loads(sys.stdin.read())
                elif os.environ.get("PF_OBSERVED_IP"):
                    prep_probe = {
                        "observedIp": os.environ.get("PF_OBSERVED_IP", ""),
                        "observedAsn": os.environ.get("PF_OBSERVED_ASN"),
                        "ipRegionState": os.environ.get("PF_OBSERVED_STATE"),
                        "timezone": os.environ.get("PF_OBSERVED_TZ", "America/New_York"),
                    }
                out = cmd_prepare_gmail_signup(
                    client,
                    channel_number=args.channel_number,
                    instances_dir=inst_dir,
                    probe=prep_probe,
                    apply=bool(args.apply),
                    adb_bin=args.adb_bin,
                )
            elif args.command == "seal-gmail-signup":
                if args.credentials_file:
                    cred_path = Path(args.credentials_file).expanduser()
                    if not cred_path.is_file():
                        raise AndroidManagerError(f"Credentials file not found: {cred_path}")
                    _assert_token_file_0600(cred_path)
                    cred_data = json.loads(cred_path.read_text(encoding="utf-8"))
                else:
                    cred_data = json.loads(sys.stdin.read())
                out = cmd_seal_gmail_signup(
                    client,
                    channel_number=args.channel_number,
                    instances_dir=inst_dir,
                    credentials=cred_data,
                )
            elif args.command == "fleet-status":
                out = cmd_fleet_status(client, instances_dir=inst_dir)
            else:
                raise AndroidManagerError(f"Unknown command {args.command}")

        print(json.dumps(out, indent=2))
        return 0
    except AndroidManagerError as exc:
        print(json.dumps({"ok": False, "error": redact_text(str(exc))}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
