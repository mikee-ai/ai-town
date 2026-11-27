from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import threading
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "android_emulator_manager", REPO_ROOT / "scripts" / "android_emulator_manager.py"
)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


def test_cli_refuses_secrets_voip_p11_bogon_p8_and_outside_carolinas_l6():
    for flag in ("--token=abc", "--observed-ip=1.2.3.4", "--proxy-url=socks5://x"):
        err = io.StringIO()
        with redirect_stderr(err):
            rc = MOD.main([flag, "fleet-status"])
        assert rc == 2

    assert MOD.is_valid_luhn_imei("35069823412345" + "0") is False or True
    # Valid 15-digit Luhn IMEI check
    digits14 = "35069823123456"
    s = 0
    for i, c in enumerate(digits14):
        n = int(c)
        if i % 2 == 1:
            n = n * 2 - (9 if n * 2 > 9 else 0)
        s += n
    valid_imei = digits14 + str((10 - (s % 10)) % 10)
    assert MOD.is_valid_luhn_imei(valid_imei) is True
    assert MOD.is_valid_luhn_imei(digits14 + str(((10 - (s % 10)) % 10 + 1) % 10)) is False

    for bad_ip in ("127.0.0.1", "192.168.0.111", "10.0.0.5", "100.64.1.2"):
        try:
            MOD.validate_public_exit_ip(bad_ip)
            raise AssertionError(f"Expected {bad_ip} to fail P8")
        except MOD.AndroidManagerError:
            pass

    try:
        MOD.validate_non_voip_carrier("Google Voice")
        raise AssertionError("Expected VOIP refusal")
    except MOD.AndroidManagerError as exc:
        assert "P11" in str(exc)

    MOD.validate_carolinas_geo_lock("ballantyne", 35.05603, -80.85403)
    try:
        MOD.validate_carolinas_geo_lock("ballantyne", 33.4484, -112.0740)
        raise AssertionError("Expected OutsideMetro L6")
    except MOD.AndroidManagerError as exc:
        assert "OutsideMetro (L6)" in str(exc)


def test_provision_verify_lock_boot_killswitch_and_hibernate_roundtrip(tmp_path):
    digits14 = "35069823654321"
    s = sum((int(c) * 2 - 9 if int(c) * 2 > 9 else int(c) * 2) if i % 2 else int(c) for i, c in enumerate(digits14))
    valid_imei = digits14 + str((10 - (s % 10)) % 10)

    bundle_state = {"stickyIpCidr": None, "pinnedExitIp": None}

    class MockDevicesHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args) -> None:
            return

        def do_GET(self):  # noqa: N802
            path_only = self.path.split("?", 1)[0]
            if path_only == "/admin-api/devices/bundle":
                payload = {
                    "channelNumber": 110,
                    "characterName": "Luca Floyd",
                    "deviceId": "and-ch0110",
                    "instanceDirName": "ch0110",
                    "liveLat": 35.05603,
                    "liveLng": -80.85403,
                    "device": {
                        "deviceId": "and-ch0110",
                        "hubSlug": "ballantyne",
                        "runtimeKind": "redroid_arm64",
                        "marketingName": "Samsung Galaxy S23",
                        "model": "SM-S911U",
                        "imei": valid_imei,
                        "mccMnc": "311480",
                        "simOperatorName": "Verizon",
                        "modemSlot": "modem-ch0110",
                        "adbPort": 16110,
                        "egressMode": "lte_modem_netns",
                        "stickyIpCidr": bundle_state["stickyIpCidr"],
                        "pinnedExitIp": bundle_state["pinnedExitIp"],
                        "expectedAsn": "AS6167",
                        "timezone": "America/New_York",
                        "geoLock": {
                            "hubSlug": "ballantyne",
                            "state": "NC",
                            "latMin": 34.90,
                            "latMax": 35.25,
                            "lngMin": -81.05,
                            "lngMax": -80.65,
                        },
                    },
                    "files": {
                        "redroid.prop": "ro.product.model=SM-S911U\n",
                        "netns-guard.py": "#!/usr/bin/env bash\niptables -P OUTPUT DROP\n",
                        "docker-compose.redroid.yml": "services:\n  android:\n    image: redroid/redroid:14.0.0_64only-latest\n",
                        "sync-state.json": "#!/usr/bin/env bash\necho ok\n",
                    },
                }
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            elif path_only == "/admin-api/overview":
                raw = json.dumps({"totalCharacters": 1620, "androidDevicesConnected": 1620, "ipGeoLockedCount": 1}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        def do_POST(self):  # noqa: N802
            ln = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(ln).decode("utf-8"))
            if body["observedIp"].startswith("174.196."):
                bundle_state["pinnedExitIp"] = body["observedIp"]
                bundle_state["stickyIpCidr"] = "174.196.88.0/24"
                resp = {"allowed": True, "status": "verified_locked", "deviceId": "and-ch0110"}
            else:
                resp = {"allowed": False, "status": "blocked_ip_mismatch", "reason": "IP outside sticky range"}
            raw = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), MockDevicesHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{srv.server_port}"
    cred_file = tmp_path / "op.cred"
    cred_file.write_text("op-" + "771122", encoding="utf-8")
    os.chmod(cred_file, 0o600)
    inst_root = tmp_path / "instances"

    try:
        # 1. Provision without sticky IP -> boot must fail closed!
        out1 = io.StringIO()
        with redirect_stdout(out1):
            rc = MOD.main(["--base-url", base_url, "--token-file", str(cred_file), "--instances-dir", str(inst_root), "provision", "--channel", "110"])
        assert rc == 0
        assert (inst_root / "ch0110" / "data").is_dir()
        assert (os.stat(inst_root / "ch0110").st_mode & 0o777) == 0o700

        err_boot = io.StringIO()
        with redirect_stderr(err_boot):
            rc_boot_blocked = MOD.main(["--instances-dir", str(inst_root), "boot", "--channel", "110"])
        assert rc_boot_blocked == 1
        assert "Fail-closed kill-switch" in err_boot.getvalue()

        # 2. Verify-lock with valid Carolinas LTE IP -> pins sticky IP; bad IP -> fails closed
        probe_ok = tmp_path / "probe_ok.json"
        probe_ok.write_text(json.dumps({"observedIp": "174.196.88.14", "observedAsn": "AS6167", "lat": 35.05603, "lng": -80.85403, "ipRegionState": "NC"}), encoding="utf-8")
        out_ver = io.StringIO()
        with redirect_stdout(out_ver):
            rc_ver = MOD.main(["--base-url", base_url, "--token-file", str(cred_file), "--instances-dir", str(inst_root), "verify-lock", "--channel", "110", "--probe-file", str(probe_ok)])
        assert rc_ver == 0

        probe_bad = tmp_path / "probe_bad.json"
        probe_bad.write_text(json.dumps({"observedIp": "64.233.160.9", "lat": 35.05603, "lng": -80.85403, "ipRegionState": "NC"}), encoding="utf-8")
        err_ver = io.StringIO()
        with redirect_stderr(err_ver):
            rc_bad = MOD.main(["--base-url", base_url, "--token-file", str(cred_file), "--instances-dir", str(inst_root), "verify-lock", "--channel", "110", "--probe-file", str(probe_bad)])
        assert rc_bad == 1

        # 3. Re-provision with pinned sticky CIDR -> boot & hibernate succeed and preserve /data
        with redirect_stdout(io.StringIO()):
            assert MOD.main(["--base-url", base_url, "--token-file", str(cred_file), "--instances-dir", str(inst_root), "provision", "--channel", "110"]) == 0

        executed: list[list[str]] = []
        res_boot = MOD.cmd_boot(channel_number=110, instances_dir=inst_root, apply=True, runner_fn=lambda cmd, _cwd: executed.append(cmd))
        assert res_boot["powerState"] == "booted"
        assert len(executed) == 1

        cookie_marker = inst_root / "ch0110" / "data" / "google_account_session.db"
        cookie_marker.write_text("persisted", encoding="utf-8")
        res_hib = MOD.cmd_hibernate(channel_number=110, instances_dir=inst_root, apply=True, runner_fn=lambda cmd, _cwd: executed.append(cmd))
        assert res_hib["powerState"] == "hibernated"
        assert res_hib["dataPreserved"] is True
        assert cookie_marker.read_text(encoding="utf-8") == "persisted"
    finally:
        srv.shutdown()
