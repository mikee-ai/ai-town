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
  - Non-loopback plain `http://` base URLs are refused.
  - Instance directories and Android `/data` volumes are created `0700` so Google login state,
    cookies, and Keystore blobs stay isolated per character on disk across hibernations.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Mapping, Sequence

FORBIDDEN_CLI_FLAGS = ("--token", "--dsn", "--password", "--observed-ip", "--proxy-url")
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
    "ringcentral",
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


class AndroidManagerError(RuntimeError):
    """Validation, security, L3/L6/P8/P11 policy, or HTTP error."""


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


def validate_carolinas_geo_lock(hub_slug: str, lat: float, lng: float) -> None:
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


def load_admin_token(
    token_file: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> str:
    env = os.environ if environ is None else environ
    if token_file:
        path = Path(token_file).expanduser()
        if not path.is_file():
            raise AndroidManagerError(f"Token file not found: {path}")
        mode = path.stat().st_mode & 0o077
        if mode != 0:
            raise AndroidManagerError(f"Token file {path} must have 0600 permissions (got 0o{mode:03o} group/other)")
        tok = path.read_text(encoding="utf-8").strip()
        if tok:
            return tok
    for key in ("AITOWN_ADMIN_TOKEN", "ADMIN_TOKEN"):
        val = str(env.get(key, "")).strip()
        if val:
            return val
    default_file = Path("~/.aitown-admin-token").expanduser()
    if default_file.is_file():
        tok = default_file.read_text(encoding="utf-8").strip()
        if tok:
            return tok
    raise AndroidManagerError(
        "Missing admin token: set AITOWN_ADMIN_TOKEN or create ~/.aitown-admin-token"
    )


class AitownDevicesClient:
    def __init__(self, base_url: str, token: str, timeout: float = 25.0) -> None:
        self.base_url = validate_base_url(base_url)
        if not token or not token.strip():
            raise AndroidManagerError("Admin token is empty")
        self._token = token.strip()
        self.timeout = timeout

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
            q = {k: str(v) for k, v in params.items() if v is not None}
            if q:
                url = f"{url}?{urllib.parse.urlencode(q)}"
        data = None
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
            "User-Agent": "phone-farm-android-manager/1.0",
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
            try:
                body = json.loads(err.read().decode("utf-8", errors="replace"))
                detail = redact_text(str(body.get("error") or f"HTTP {err.code}"))
            except Exception:
                detail = f"HTTP {err.code}"
            raise AndroidManagerError(f"{method} {rel} failed ({err.code}): {detail}") from err
        except urllib.error.URLError as err:
            raise AndroidManagerError(
                f"{method} {rel} network error: {redact_text(str(err.reason))}"
            ) from err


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
    instances_dir.mkdir(parents=True, exist_ok=True)
    inst_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(inst_dir, 0o700)
    os.chmod(data_dir, 0o700)

    written: list[str] = []
    for name, content in files.items():
        safe_name = re.sub(r"[^A-Za-z0-9_.-]", "_", str(name))
        if safe_name in ("", ".", "..") or "/" in safe_name:
            raise AndroidManagerError(f"Unsafe bundle filename {safe_name!r}")
        out_path = inst_dir / safe_name
        out_path.write_text(str(content), encoding="utf-8")
        os.chmod(out_path, 0o750 if safe_name.endswith((".sh", ".py")) else 0o600)
        written.append(safe_name)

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

    return {
        "ok": True,
        "channelNumber": int(channel_number),
        "characterName": bundle.get("characterName"),
        "deviceId": device.get("deviceId"),
        "marketingName": device.get("marketingName"),
        "maskedImei": mask_imei(imei),
        "mccMnc": device.get("mccMnc"),
        "modemSlot": device.get("modemSlot"),
        "instanceDir": str(inst_dir),
        "persistentDataDir": str(data_dir),
        "filesWritten": sorted(written),
    }


def evaluate_local_probe(manifest: Mapping[str, Any], probe: Mapping[str, Any]) -> None:
    expected_dev = str(manifest.get("deviceId") or "")
    probe_dev = str(probe.get("deviceId") or expected_dev)
    if probe_dev != expected_dev:
        raise AndroidManagerError(
            f"One-Device Law (L3): expected {expected_dev}, got {probe_dev}"
        )

    obs_ip = validate_public_exit_ip(str(probe.get("observedIp") or ""))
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
    lat = float(probe["lat"])
    lng = float(probe["lng"])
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
    if instances_dir is not None:
        m_path = instances_dir / f"ch{int(channel_number):04d}" / "device-manifest.json"
        if m_path.is_file():
            manifest = json.loads(m_path.read_text(encoding="utf-8"))
            evaluate_local_probe(manifest, probe)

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
    if not manifest.get("stickyIpCidr") and not manifest.get("pinnedExitIp"):
        raise AndroidManagerError(
            "Fail-closed kill-switch: configure stickyIpCidr or pinnedExitIp before booting Android"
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

    p_prov = sub.add_parser("provision", help="Materialize 1:1 Redroid + kill-switch instance on disk")
    p_prov.add_argument("--channel", dest="channel_number", type=int, required=True)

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
        if args.command == "boot":
            out = cmd_boot(
                channel_number=args.channel_number,
                instances_dir=inst_dir,
                max_running=args.max_running,
                apply=bool(args.apply),
            )
        elif args.command == "hibernate":
            out = cmd_hibernate(
                channel_number=args.channel_number,
                instances_dir=inst_dir,
                apply=bool(args.apply),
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
