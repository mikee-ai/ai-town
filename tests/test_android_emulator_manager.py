from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "android_emulator_manager", REPO_ROOT / "scripts" / "android_emulator_manager.py"
)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


def _make_luhn_imei(digits14: str) -> str:
    s = sum(
        (int(c) * 2 - 9 if int(c) * 2 > 9 else int(c) * 2) if i % 2 else int(c)
        for i, c in enumerate(digits14)
    )
    return digits14 + str((10 - (s % 10)) % 10)


FAKE_EXIF_JPEG = (
    b"\xff\xd8\xff\xe1\x00\x10Exif\x00\x00II*\x00\x08\x00\x00\x00\x00\x00"
    b"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\xff\xd9"
)
FAKE_ICS = (
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n"
    "SUMMARY:Morning Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
)


@contextmanager
def _isolated_home(home_dir: Path):
    with mock.patch.dict(os.environ, {"HOME": str(home_dir)}):
        os.environ.pop("AITOWN_ADMIN_TOKEN", None)
        os.environ.pop("ADMIN_TOKEN", None)
        yield


class AndroidEmulatorManagerTests(unittest.TestCase):
    def test_cli_refuses_secrets_voip_p11_bogon_p8_and_outside_carolinas_l6(self):
        for flag in ("--token=abc", "--observed-ip=1.2.3.4", "--proxy-url=socks5://x"):
            err = io.StringIO()
            with redirect_stderr(err):
                rc = MOD.main([flag, "fleet-status"])
            self.assertEqual(rc, 2)

        digits14 = "35069823123456"
        valid_imei = _make_luhn_imei(digits14)
        self.assertIs(MOD.is_valid_luhn_imei(valid_imei), True)
        bad_check = str((int(valid_imei[-1]) + 1) % 10)
        self.assertIs(MOD.is_valid_luhn_imei(digits14 + bad_check), False)

        for bad_ip in ("127.0.0.1", "192.168.0.111", "10.0.0.5", "100.64.1.2"):
            with self.assertRaises(MOD.AndroidManagerError):
                MOD.validate_public_exit_ip(bad_ip)

        for voip_name in ("Google Voice", "Grasshopper", "Dingtone", "Hushed", "Skype"):
            with self.assertRaisesRegex(MOD.AndroidManagerError, "P11"):
                MOD.validate_non_voip_carrier(voip_name)

        MOD.validate_carolinas_geo_lock("ballantyne", 35.05603, -80.85403)
        with self.assertRaisesRegex(MOD.AndroidManagerError, r"OutsideMetro \(L6\)"):
            MOD.validate_carolinas_geo_lock("ballantyne", 33.4484, -112.0740)

    def test_default_and_custom_token_files_enforce_0600_permissions(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            fake_home = tmp_path / "home"
            fake_home.mkdir()
            default_cred = fake_home / ".aitown-admin-token"
            default_cred.write_text("op-" + "445566", encoding="utf-8")
            os.chmod(default_cred, 0o644)

            with _isolated_home(fake_home):
                with self.assertRaisesRegex(MOD.AndroidManagerError, "0600"):
                    MOD.load_admin_token(None, environ={})

                os.chmod(default_cred, 0o600)
                self.assertEqual(
                    MOD.load_admin_token(None, environ={}), "op-" + "445566"
                )

                explicit_bad = tmp_path / "bad.cred"
                explicit_bad.write_text("op-" + "990011", encoding="utf-8")
                os.chmod(explicit_bad, 0o640)
                with self.assertRaisesRegex(MOD.AndroidManagerError, "0600"):
                    MOD.load_admin_token(str(explicit_bad), environ={})

    def test_provision_verify_lock_boot_killswitch_and_hibernate_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            with _isolated_home(tmp_path):
                self._run_provision_verify_lock_boot_killswitch_and_hibernate_roundtrip(
                    tmp_path
                )

    def _run_provision_verify_lock_boot_killswitch_and_hibernate_roundtrip(
        self, tmp_path: Path
    ):

        valid_imei = _make_luhn_imei("35069823654321")
        bundle_state = {"stickyIpCidr": None, "pinnedExitIp": None}
        power_events: list[dict] = []
        configure_events: list[dict] = []
        gps_fix_posts: list[dict] = []

        class MockDevicesHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args) -> None:
                return

            def _send_json(self, code: int, payload: dict) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):  # noqa: N802
                parsed = urllib.parse.urlparse(self.path)
                path_only = parsed.path
                qs = urllib.parse.parse_qs(parsed.query)
                if path_only == "/admin-api/health":
                    self._send_json(200, {"ok": True, "service": "aitown-admin-backend", "authRequired": True})
                elif path_only == "/admin-api/devices/bundle":
                    ch = int((qs.get("ch") or ["110"])[0])
                    ch_pad = f"ch{ch:04d}"
                    dev_imei = _make_luhn_imei(f"35069823{ch:06d}")
                    payload = {
                        "channelNumber": ch,
                        "characterName": "Luca Floyd" if ch == 110 else f"Resident {ch}",
                        "deviceId": f"and-{ch_pad}",
                        "instanceDirName": ch_pad,
                        "liveLat": 35.05603,
                        "liveLng": -80.85403,
                        "device": {
                            "deviceId": f"and-{ch_pad}",
                            "hubSlug": "ballantyne",
                            "runtimeKind": "redroid_arm64",
                            "marketingName": "Samsung Galaxy S23",
                            "model": "SM-S911U",
                            "imei": dev_imei,
                            "maskedImei": MOD.mask_imei(dev_imei),
                            "androidId": f"a1b2c3d4e5f6{ch:04x}",
                            "wifiMac": "d0:22:be:11:22:33",
                            "wifiBssid": "70:3a:cb:44:55:67",
                            "wifiSsid": "Ballantyne-5G",
                            "mccMnc": "311480",
                            "simOperatorName": "Verizon",
                            "modemSlot": f"modem-{ch_pad}",
                            "adbPort": 16000 + ch,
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
                            "docker-compose.redroid.yml": "services:\n  android:\n    image: redroid/redroid:14.0.0_64only\n",
                            "sync-state.json": json.dumps(
                                {
                                    "adbTarget": f"127.0.0.1:{16000 + ch}",
                                    "deviceId": f"and-{ch_pad}",
                                    "liveLat": 35.05603,
                                    "liveLng": -80.85403,
                                    "timezone": "America/New_York",
                                }
                            ),
                        },
                    }
                    self._send_json(200, payload)
                elif path_only == "/admin-api/overview":
                    self._send_json(
                        200,
                        {"totalCharacters": 1620, "androidDevicesConnected": 1620, "ipGeoLockedCount": 1},
                    )
                elif path_only == "/admin-api/characters":
                    lim = int((qs.get("limit") or ["50"])[0])
                    items = [
                        {"channelNumber": 109, "character": {"channelNumber": 109, "name": "Resident 109"}},
                        {"channelNumber": 110, "character": {"channelNumber": 110, "name": "Luca Floyd"}},
                        {"channelNumber": 111, "character": {"channelNumber": 111, "name": "Resident 111"}},
                    ][:lim]
                    self._send_json(200, {"total": len(items), "items": items})
                elif path_only == "/admin-api/location-history":
                    self._send_json(
                        200,
                        {
                            "attached": True,
                            "channelNumber": 110,
                            "characterName": "Luca Floyd",
                            "hubSlug": "ballantyne",
                            "liveFix": {
                                "lat": 35.05603,
                                "lng": -80.85403,
                                "accuracyM": 4.4,
                                "speedMps": 0.0,
                                "bearingDeg": 90.0,
                                "placeName": "Brixx Wood Fired Pizza",
                                "address": "Ballantyne Village Way, Charlotte, NC",
                            },
                            "days": [],
                        },
                    )
                elif path_only == "/admin-api/photos/manifest":
                    self._send_json(
                        200,
                        {
                            "channelNumber": 110,
                            "characterName": "Luca Floyd",
                            "hubSlug": "ballantyne",
                            "shots": [
                                {
                                    "index": 0,
                                    "filename": "S23_20261127_120000.jpg",
                                    "placeName": "Brixx Wood Fired Pizza",
                                    "lat": 35.05603,
                                    "lng": -80.85403,
                                    "make": "Samsung",
                                    "model": "SM-S911U",
                                }
                            ],
                        },
                    )
                elif path_only == "/admin-api/photos/jpeg":
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(len(FAKE_EXIF_JPEG)))
                    self.end_headers()
                    self.wfile.write(FAKE_EXIF_JPEG)
                elif path_only == "/admin-api/calendar/ics":
                    raw_ics = FAKE_ICS.encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/calendar; charset=utf-8")
                    self.send_header("Content-Length", str(len(raw_ics)))
                    self.end_headers()
                    self.wfile.write(raw_ics)
                else:
                    self._send_json(404, {"ok": False, "error": "Not found"})

            def do_POST(self):  # noqa: N802
                ln = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(ln).decode("utf-8")) if ln else {}
                path_only = self.path.split("?", 1)[0]
                if path_only == "/admin-api/devices/heartbeat":
                    if body["observedIp"].startswith("174.196."):
                        bundle_state["pinnedExitIp"] = body["observedIp"]
                        bundle_state["stickyIpCidr"] = "174.196.88.0/24"
                        resp = {"allowed": True, "status": "verified_locked", "deviceId": "and-ch0110"}
                    else:
                        resp = {
                            "allowed": False,
                            "status": "blocked_ip_mismatch",
                            "reason": "IP outside sticky range",
                        }
                    self._send_json(200, resp)
                elif path_only == "/admin-api/devices/power":
                    power_events.append(body)
                    self._send_json(
                        200,
                        {
                            "channelNumber": body["channelNumber"],
                            "deviceId": f"and-ch{int(body['channelNumber']):04d}",
                            "powerState": body["powerState"],
                        },
                    )
                elif path_only == "/admin-api/devices/configure":
                    configure_events.append(body)
                    if body.get("stickyIpCidr"):
                        bundle_state["stickyIpCidr"] = body["stickyIpCidr"]
                    if body.get("pinnedExitIp"):
                        bundle_state["pinnedExitIp"] = body["pinnedExitIp"]
                    self._send_json(
                        200,
                        {
                            "channelNumber": body["channelNumber"],
                            "deviceId": f"and-ch{int(body['channelNumber']):04d}",
                            "runtimeKind": body.get("runtimeKind", "redroid_arm64"),
                            "egressMode": body.get("egressMode", "lte_modem_netns"),
                            "stickyIpCidr": bundle_state["stickyIpCidr"],
                            "maskedPinnedExitIp": MOD.mask_ip(bundle_state["pinnedExitIp"]),
                            "expectedAsn": body.get("expectedAsn", "AS6167"),
                        },
                    )
                elif path_only == "/admin-api/location-history/fix":
                    gps_fix_posts.append(body)
                    self._send_json(
                        200,
                        {
                            "_id": "characterLocationHistory:1",
                            "channelNumber": body["channelNumber"],
                            "lat": body["lat"],
                            "lng": body["lng"],
                            "placeName": body.get("placeName"),
                        },
                    )
                else:
                    self._send_json(404, {"ok": False, "error": "Not found"})

        srv = ThreadingHTTPServer(("127.0.0.1", 0), MockDevicesHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base_url = f"http://127.0.0.1:{srv.server_port}"
        cred_file = tmp_path / "op.cred"
        cred_file.write_text("op-" + "771122", encoding="utf-8")
        os.chmod(cred_file, 0o600)
        inst_root = tmp_path / "instances"

        try:
            # 1. Provision persists androidId, wifiMac, wifiBssid, wifiSsid, maskedImei inside 0600 manifest
            out1 = io.StringIO()
            with redirect_stdout(out1):
                rc = MOD.main(
                    [
                        "--base-url",
                        base_url,
                        "--token-file",
                        str(cred_file),
                        "--instances-dir",
                        str(inst_root),
                        "provision",
                        "--channel",
                        "110",
                    ]
                )
            assert rc == 0
            manifest_path = inst_root / "ch0110" / "device-manifest.json"
            assert (os.stat(inst_root).st_mode & 0o777) == 0o700
            assert (os.stat(inst_root / "ch0110").st_mode & 0o777) == 0o700
            assert (os.stat(manifest_path).st_mode & 0o777) == 0o600
            manifest_doc = json.loads(manifest_path.read_text(encoding="utf-8"))
            assert manifest_doc["androidId"] == f"a1b2c3d4e5f6{110:04x}"
            assert manifest_doc["wifiMac"] == "d0:22:be:11:22:33"
            assert manifest_doc["wifiBssid"] == "70:3a:cb:44:55:67"
            assert manifest_doc["wifiSsid"] == "Ballantyne-5G"
            assert manifest_doc["maskedImei"].startswith("350698*****")
            assert "imei" not in manifest_doc

            # Boot without sticky IP still fails closed even after refreshing bundle
            err_boot = io.StringIO()
            with redirect_stderr(err_boot):
                rc_boot_blocked = MOD.main(
                    [
                        "--base-url",
                        base_url,
                        "--token-file",
                        str(cred_file),
                        "--instances-dir",
                        str(inst_root),
                        "boot",
                        "--channel",
                        "110",
                    ]
                )
            assert rc_boot_blocked == 1
            assert "Fail-closed kill-switch" in err_boot.getvalue()

            # 2. Verify-lock pins sticky IP on server; cmd_boot auto-refreshes stale manifest from bundle!
            probe_ok = tmp_path / "probe_ok.json"
            probe_ok.write_text(
                json.dumps(
                    {
                        "observedIp": "174.196.88.14",
                        "observedAsn": "AS6167",
                        "lat": 35.05603,
                        "lng": -80.85403,
                        "ipRegionState": "NC",
                    }
                ),
                encoding="utf-8",
            )
            with redirect_stdout(io.StringIO()):
                assert (
                    MOD.main(
                        [
                            "--base-url",
                            base_url,
                            "--token-file",
                            str(cred_file),
                            "--instances-dir",
                            str(inst_root),
                            "verify-lock",
                            "--channel",
                            "110",
                            "--probe-file",
                            str(probe_ok),
                        ]
                    )
                    == 0
                )

            # Notice: local manifest STILL has stickyIpCidr=None before boot!
            assert json.loads(manifest_path.read_text(encoding="utf-8"))["stickyIpCidr"] is None

            # Host device check fails closed when /dev/binder* and /dev/binderfs are missing on apply=True (runner_fn=None)
            fake_dev_missing = tmp_path / "dev_missing"
            (fake_dev_missing / "net").mkdir(parents=True)
            (fake_dev_missing / "net" / "tun").write_text("", encoding="utf-8")
            client = MOD.AitownDevicesClient(base_url, "op-" + "771122")
            with (
                mock.patch.object(MOD, "DEFAULT_DEV_ROOT", fake_dev_missing),
                mock.patch.object(MOD, "_list_running_redroid_containers", return_value=[]),
            ):
                with self.assertRaisesRegex(MOD.AndroidManagerError, "binder"):
                    MOD.cmd_boot(
                        channel_number=110,
                        instances_dir=inst_root,
                        apply=True,
                        runner_fn=None,
                        client=client,
                    )

            # Local manifest was refreshed from bundle before host check!
            assert json.loads(manifest_path.read_text(encoding="utf-8"))["stickyIpCidr"] == "174.196.88.0/24"

            # 3. main() boot & hibernate pass authenticated client -> POST /admin-api/devices/power!
            fake_dev_ok = tmp_path / "dev_ok"
            (fake_dev_ok / "net").mkdir(parents=True)
            (fake_dev_ok / "net" / "tun").write_text("", encoding="utf-8")
            (fake_dev_ok / "binderfs").mkdir(parents=True)
            (fake_dev_ok / "binderfs" / "binder-control").write_text("", encoding="utf-8")

            compose_calls: list[list[str]] = []

            def fake_subproc_run(argv, **_kwargs):
                compose_calls.append(list(argv))
                return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")

            cookie_marker = inst_root / "ch0110" / "data" / "google_account_session.db"
            cookie_marker.write_text("persisted", encoding="utf-8")

            with (
                mock.patch.object(MOD, "DEFAULT_DEV_ROOT", fake_dev_ok),
                mock.patch.object(MOD, "_list_running_redroid_containers", return_value=[]),
                mock.patch.object(MOD.subprocess, "run", fake_subproc_run),
            ):

                with redirect_stdout(io.StringIO()):
                    rc_boot_apply = MOD.main(
                        [
                            "--base-url",
                            base_url,
                            "--token-file",
                            str(cred_file),
                            "--instances-dir",
                            str(inst_root),
                            "boot",
                            "--channel",
                            "110",
                            "--apply",
                        ]
                    )
                assert rc_boot_apply == 0

                with redirect_stdout(io.StringIO()):
                    rc_hib_apply = MOD.main(
                        [
                            "--base-url",
                            base_url,
                            "--token-file",
                            str(cred_file),
                            "--instances-dir",
                            str(inst_root),
                            "hibernate",
                            "--channel",
                            "110",
                            "--apply",
                        ]
                    )
                assert rc_hib_apply == 0

            assert power_events == [
                {"channelNumber": 110, "powerState": "booted"},
                {"channelNumber": 110, "powerState": "hibernated"},
            ]
            assert cookie_marker.read_text(encoding="utf-8") == "persisted"

            # 4. configure-device solves bootstrap deadlock in a single command!
            bundle_state["stickyIpCidr"] = None
            bundle_state["pinnedExitIp"] = None
            cfg_root = tmp_path / "cfg_instances"
            cfg_file = tmp_path / "ch0110_cfg.json"
            cfg_file.write_text(
                json.dumps(
                    {
                        "egressMode": "wireguard_sticky",
                        "stickyIpCidr": "174.196.99.0/24",
                        "expectedAsn": "AS6167",
                        "carrier": "US Mobile (Warp)",
                    }
                ),
                encoding="utf-8",
            )
            cfg_out = io.StringIO()
            with redirect_stdout(cfg_out):
                rc_cfg = MOD.main(
                    [
                        "--base-url",
                        base_url,
                        "--token-file",
                        str(cred_file),
                        "--instances-dir",
                        str(cfg_root),
                        "configure-device",
                        "--channel",
                        "110",
                        "--config-file",
                        str(cfg_file),
                    ]
                )
            assert rc_cfg == 0
            cfg_res = json.loads(cfg_out.getvalue())
            assert cfg_res["stickyIpCidr"] == "174.196.99.0/24"
            assert len(configure_events) == 1
            assert (
                json.loads((cfg_root / "ch0110" / "device-manifest.json").read_text(encoding="utf-8"))[
                    "stickyIpCidr"
                ]
                == "174.196.99.0/24"
            )

            # 5. provision-fleet resolves both --channels ranges and --hub --limit
            fleet_root = tmp_path / "fleet_instances"
            fleet_out = io.StringIO()
            with redirect_stdout(fleet_out):
                rc_fleet = MOD.main(
                    [
                        "--base-url",
                        base_url,
                        "--token-file",
                        str(cred_file),
                        "--instances-dir",
                        str(fleet_root),
                        "provision-fleet",
                        "--channels",
                        "1-2",
                        "--hub",
                        "ballantyne",
                        "--limit",
                        "2",
                    ]
                )
            assert rc_fleet == 0
            fleet_res = json.loads(fleet_out.getvalue())
            assert fleet_res["channels"] == [1, 2, 109, 110]
            assert fleet_res["provisionedCount"] == 4
            for ch_expected in ("ch0001", "ch0002", "ch0109", "ch0110"):
                assert (fleet_root / ch_expected / "device-manifest.json").is_file()

            fleet_parallel_root = tmp_path / "fleet_parallel"
            fleet_par_res = MOD.cmd_provision_fleet(
                client,
                instances_dir=fleet_parallel_root,
                channels_spec="1-4",
                workers=2,
            )
            assert fleet_par_res["channels"] == [1, 2, 3, 4]
            assert fleet_par_res["provisionedCount"] == 4
            assert [r["channelNumber"] for r in fleet_par_res["instances"]] == [1, 2, 3, 4]

            # 6. sync-phone dry-run & --apply (ADB android_id, timezone, GPS fix, EXIF DCIM scan_file, .ics, sync-state.json)
            dry_sync_out = io.StringIO()
            with redirect_stdout(dry_sync_out):
                rc_sync_dry = MOD.main(
                    [
                        "--base-url",
                        base_url,
                        "--token-file",
                        str(cred_file),
                        "--instances-dir",
                        str(cfg_root),
                        "sync-phone",
                        "--channel",
                        "110",
                    ]
                )
            assert rc_sync_dry == 0
            dry_sync = json.loads(dry_sync_out.getvalue())
            assert dry_sync["applied"] is False
            assert dry_sync["photoCount"] == 1
            assert dry_sync["calendar"]["remotePath"] == "/sdcard/Download/ch0110.ics"
            assert len(gps_fix_posts) == 0

            adb_log: list[list[str]] = []

            def fake_adb_runner(argv: list[str]) -> str:
                adb_log.append(list(argv))
                joined = " ".join(argv)
                if "connect 127.0.0.1:16110" in joined:
                    return "connected to 127.0.0.1:16110\n"
                if "settings get secure android_id" in joined:
                    return f"a1b2c3d4e5f6{110:04x}\n"
                if "getprop persist.sys.timezone" in joined:
                    return "America/New_York\n"
                return ""

            apply_sync = MOD.cmd_sync_phone(
                client,
                channel_number=110,
                instances_dir=cfg_root,
                apply=True,
                adb_runner=fake_adb_runner,
            )
            assert apply_sync["applied"] is True
            assert len(gps_fix_posts) == 1
            assert gps_fix_posts[0]["deviceId"] == "and-ch0110"
            self.assertAlmostEqual(gps_fix_posts[0]["lat"], 35.05603, places=5)
            flat_adb = "\n".join(" ".join(cmd) for cmd in adb_log)
            assert "connect 127.0.0.1:16110" in flat_adb
            assert f"settings put secure android_id a1b2c3d4e5f6{110:04x}" in flat_adb
            assert "setprop persist.sys.timezone America/New_York" in flat_adb
            assert "set-test-provider-location gps --location 35.056030,-80.854030" in flat_adb
            assert "content call --uri content://media --method scan_file" in flat_adb
            assert "/sdcard/Download/ch0110.ics" in flat_adb

            synced_state = json.loads(
                (cfg_root / "ch0110" / "sync-state.json").read_text(encoding="utf-8")
            )
            assert synced_state["calendarPath"] == "/sdcard/Download/ch0110.ics"
            assert synced_state["photoCount"] == 1
            assert "lastSyncedAt" in synced_state

            # 7. doctor [--json] exits 0 with remediation hints when binder_linux / adb are missing
            doc_out = io.StringIO()
            orig_which = MOD.shutil.which
            with (
                mock.patch.object(MOD, "DEFAULT_DEV_ROOT", fake_dev_missing),
                mock.patch.object(MOD, "DEFAULT_PROC_MODULES", tmp_path / "no_modules"),
                mock.patch.object(MOD, "DEFAULT_SYS_BINDER", tmp_path / "no_sys_binder"),
                mock.patch.object(
                    MOD.shutil,
                    "which",
                    lambda name: None if name in ("adb", "gammu", "gammu-smsd") else orig_which(name),
                ),
            ):
                with redirect_stdout(doc_out):
                    rc_doc = MOD.main(
                        [
                            "--base-url",
                            base_url,
                            "--token-file",
                            str(cred_file),
                            "doctor",
                            "--json",
                        ]
                    )
            assert rc_doc == 0
            doc_report = json.loads(doc_out.getvalue())
            assert doc_report["ok"] is True
            assert doc_report["checks"]["binder"]["ok"] is False
            assert doc_report["checks"]["adb"]["ok"] is False
            assert doc_report["checks"]["adminToken"]["ok"] is True
            assert doc_report["checks"]["adminApiHealth"]["ok"] is True
            joined_hints = " ".join(doc_report["remediations"])
            assert "bootstrap-spark-redroid.sh" in joined_hints
            assert "adb" in joined_hints

            # doctor without --json also returns structured JSON report cleanly (exit 0)
            doc_plain = io.StringIO()
            with redirect_stdout(doc_plain):
                assert MOD.main(["--base-url", base_url, "--token-file", str(cred_file), "doctor"]) == 0
            assert json.loads(doc_plain.getvalue())["ok"] is True

            # configure-device --stdin-json + P8/P11 refusal guards
            stdin_cfg = json.dumps({"egressMode": "lte_modem_netns", "pinnedExitIp": "174.196.88.55"})
            with mock.patch.object(sys, "stdin", io.StringIO(stdin_cfg)):
                with redirect_stdout(io.StringIO()):
                    assert (
                        MOD.main(
                            [
                                "--base-url",
                                base_url,
                                "--token-file",
                                str(cred_file),
                                "--instances-dir",
                                str(cfg_root),
                                "configure-device",
                                "--channel",
                                "110",
                                "--stdin-json",
                            ]
                        )
                        == 0
                    )
            with self.assertRaisesRegex(MOD.AndroidManagerError, "P8"):
                MOD.cmd_configure_device(
                    client,
                    channel_number=110,
                    config={"pinnedExitIp": "192.168.1.50"},
                    instances_dir=cfg_root,
                )
            with self.assertRaisesRegex(MOD.AndroidManagerError, "P11"):
                MOD.cmd_configure_device(
                    client,
                    channel_number=110,
                    config={"carrier": "Twilio"},
                    instances_dir=cfg_root,
                )

            # sync-phone --apply fails closed on ADB connection failure or android_id mismatch
            with self.assertRaisesRegex(MOD.AndroidManagerError, "failed to connect"):
                MOD.cmd_sync_phone(
                    client,
                    channel_number=110,
                    instances_dir=cfg_root,
                    apply=True,
                    adb_runner=lambda _argv: "failed to connect to 127.0.0.1:16110\n",
                )
            with self.assertRaisesRegex(MOD.AndroidManagerError, "android_id verification failed"):
                MOD.cmd_sync_phone(
                    client,
                    channel_number=110,
                    instances_dir=cfg_root,
                    apply=True,
                    adb_runner=lambda argv: "0000000000000000\n"
                    if "settings get secure android_id" in " ".join(argv)
                    else "connected to 127.0.0.1:16110\n",
                )
        finally:
            srv.shutdown()


    def test_prepare_and_seal_gmail_signup_pins_home_gps_enforces_0600_and_locks_lifetime_origin(
        self,
    ):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            with _isolated_home(tmp_path):
                self._run_prepare_and_seal_gmail_signup_pins_home_gps_enforces_0600_and_locks_lifetime_origin(
                    tmp_path
                )

    def _run_prepare_and_seal_gmail_signup_pins_home_gps_enforces_0600_and_locks_lifetime_origin(
        self, tmp_path: Path
    ):

        # Secret flags on CLI argv must be rejected with exit code 2
        for flag in ("--app-password=abcd", "--totp-secret=JBSW", "--oauth-refresh-token=1//x"):
            err = io.StringIO()
            with redirect_stderr(err):
                assert MOD.main([flag, "fleet-status"]) == 2

        signup_state: dict = {"prepared": None, "sealed": None}
        prepare_posts: list[dict] = []
        complete_posts: list[dict] = []

        class MockSignupHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args) -> None:
                return

            def _send_json(self, code: int, payload: dict) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):  # noqa: N802
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path == "/admin-api/devices/bundle":
                    dev_imei = _make_luhn_imei("35069823000110")
                    sticky = (
                        signup_state["prepared"]["stickyIpCidr"]
                        if signup_state["prepared"]
                        else "174.196.99.0/24"
                    )
                    self._send_json(
                        200,
                        {
                            "channelNumber": 110,
                            "characterName": "Luca Floyd",
                            "deviceId": "and-ch0110",
                            "instanceDirName": "ch0110",
                            "liveLat": 35.0552,
                            "liveLng": -80.8461,
                            "device": {
                                "deviceId": "and-ch0110",
                                "hubSlug": "ballantyne",
                                "runtimeKind": "redroid_arm64",
                                "marketingName": "Samsung Galaxy S23",
                                "model": "SM-S911U",
                                "imei": dev_imei,
                                "maskedImei": MOD.mask_imei(dev_imei),
                                "androidId": "a1b2c3d4e5f6006e",
                                "wifiMac": "d0:22:be:11:22:33",
                                "wifiBssid": "70:3a:cb:44:55:67",
                                "wifiSsid": "147Ballant-5G",
                                "mccMnc": "311480",
                                "simOperatorName": "Verizon",
                                "modemSlot": "modem-ch0110",
                                "adbPort": 16110,
                                "egressMode": "socks5_tun2socks",
                                "stickyIpCidr": sticky,
                                "pinnedExitIp": "174.196.99.42",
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
                                "docker-compose.redroid.yml": "services:\n  android:\n    image: redroid\n",
                            },
                        },
                    )
                elif parsed.path == "/admin-api/gmail-signup/plan":
                    self._send_json(
                        200,
                        {
                            "channelNumber": 110,
                            "characterName": "Luca Floyd",
                            "profile": {
                                "channelNumber": 110,
                                "characterName": "Luca Floyd",
                                "birthDate": "1969-04-12",
                                "hubSlug": "ballantyne",
                                "city": "Charlotte",
                                "state": "NC",
                                "postal": "28277",
                                "homeAddress": "147 Ballantyne Crossing Avenue, Charlotte, NC 28277",
                                "homeLat": 35.06008,
                                "homeLng": -80.85210,
                                "signupLat": 35.06012,
                                "signupLng": -80.85206,
                                "distanceFromHomeM": 5.8,
                                "timezone": "America/New_York",
                                "deviceId": "and-ch0110",
                                "handsetMarketingName": "Samsung Galaxy S23",
                                "wifiSsid": "147Ballant-5G",
                                "wifiBssid": "70:3a:cb:44:55:67",
                                "candidateEmails": ["luca.floyd.69@gmail.com"],
                                "recoveryEmail": "ch0110@aitown.tv",
                                "maskedRecoveryPhone": "+1 (704) ***-8819",
                                "operatorSteps": ["Step 1", "Step 2"],
                            },
                            "deviceLock": {
                                "deviceId": "and-ch0110",
                                "lockComplianceStatus": "verified_locked",
                                "stickyIpCidr": "174.196.99.0/24",
                            },
                            "prepared": signup_state["prepared"],
                            "sealed": signup_state["sealed"],
                        },
                    )
                else:
                    self._send_json(404, {"ok": False, "error": "Not found"})

            def do_POST(self):  # noqa: N802
                ln = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(ln).decode("utf-8")) if ln else {}
                path_only = self.path.split("?", 1)[0]
                if path_only == "/admin-api/gmail-signup/prepare":
                    prepare_posts.append(body)
                    signup_state["prepared"] = {
                        "preparedAt": 1764300020000,
                        "signupLat": 35.06012,
                        "signupLng": -80.85206,
                        "stickyIpCidr": "174.196.99.0/24",
                        "maskedExitIp": "174.196.*.*",
                        "asn": "AS6167",
                    }
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "allowed": True,
                            "channelNumber": 110,
                            "deviceId": "and-ch0110",
                            "stickyIpCidr": "174.196.99.0/24",
                            "maskedExitIp": "174.196.*.*",
                            "asn": "AS6167",
                            "signupLat": 35.06012,
                            "signupLng": -80.85206,
                            "distanceFromHomeM": 5.8,
                        },
                    )
                elif path_only == "/admin-api/gmail-signup/complete":
                    complete_posts.append(body)
                    signup_state["sealed"] = {
                        "email": body["email"],
                        "signupState": "sealed",
                        "signupDeviceId": "and-ch0110",
                        "signupHomeAddress": "147 Ballantyne Crossing Avenue, Charlotte, NC 28277",
                        "signupHomeLat": 35.06008,
                        "signupHomeLng": -80.85210,
                        "signupHubSlug": "ballantyne",
                        "signupRegionState": "NC",
                        "signupTimezone": "America/New_York",
                        "signupStickyCidr": "174.196.99.0/24",
                        "maskedSignupExitIp": "174.196.*.*",
                        "signupAsn": "AS6167",
                    }
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "channelNumber": 110,
                            "characterName": "Luca Floyd",
                            "gmail": signup_state["sealed"],
                            "liveVerification": {"ok": True, "verificationState": "live_verified"},
                        },
                    )
                elif path_only == "/admin-api/location-history/fix":
                    self._send_json(200, {"_id": "fix:1", "channelNumber": 110})
                elif path_only == "/admin-api/devices/heartbeat":
                    self._send_json(200, {"allowed": True, "status": "verified_locked", "deviceId": "and-ch0110"})
                else:
                    self._send_json(404, {"ok": False, "error": "Not found"})

        srv = ThreadingHTTPServer(("127.0.0.1", 0), MockSignupHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base_url = f"http://127.0.0.1:{srv.server_port}"
        cred_file = tmp_path / "op.cred"
        cred_file.write_text("op-" + "889900", encoding="utf-8")
        os.chmod(cred_file, 0o600)
        inst_root = tmp_path / "signup_instances"

        try:
            client = MOD.AitownDevicesClient(base_url, "op-" + "889900")

            # 0. Dry-run (apply=False) makes zero POST mutations and writes no dossier file; --probe-file enforces 0600
            dry_prep = MOD.cmd_prepare_gmail_signup(
                client,
                channel_number=110,
                instances_dir=inst_root,
                probe={"observedIp": "174.196.99.42", "observedAsn": "AS6167", "ipRegionState": "NC"},
                apply=False,
            )
            assert dry_prep["applied"] is False
            assert len(prepare_posts) == 0
            assert not (inst_root / "ch0110" / "gmail-signup-dossier.json").exists()

            bad_probe = tmp_path / "probe_644.json"
            bad_probe.write_text(json.dumps({"observedIp": "174.196.99.42"}), encoding="utf-8")
            os.chmod(bad_probe, 0o644)
            err_probe = io.StringIO()
            with redirect_stderr(err_probe):
                assert (
                    MOD.main(
                        [
                            "--base-url",
                            base_url,
                            "--token-file",
                            str(cred_file),
                            "--instances-dir",
                            str(inst_root),
                            "prepare-gmail-signup",
                            "--channel",
                            "110",
                            "--probe-file",
                            str(bad_probe),
                        ]
                    )
                    == 1
                )
            assert "0600" in err_probe.getvalue()

            # 1. Refuses --apply before home origin is prepared/locked
            with self.assertRaisesRegex(MOD.AndroidManagerError, "prepare"):
                MOD.cmd_prepare_gmail_signup(
                    client,
                    channel_number=110,
                    instances_dir=inst_root,
                    apply=True,
                    adb_runner=lambda _argv: "",
                )

            # 2. Prepare with probe locks home origin, writes 0600 dossier, pins ADB GPS to HOME (35.06012, -80.85206, NOT workplace 35.0552!), and opens Android ADD_ACCOUNT_SETTINGS
            adb_cmds: list[list[str]] = []

            def fake_adb(argv: list[str]) -> str:
                adb_cmds.append(list(argv))
                joined = " ".join(argv)
                if "connect 127.0.0.1:16110" in joined:
                    return "connected to 127.0.0.1:16110\n"
                if "settings get secure android_id" in joined:
                    return "a1b2c3d4e5f6006e\n"
                if "getprop persist.sys.timezone" in joined:
                    return "America/New_York\n"
                return ""

            prep_res = MOD.cmd_prepare_gmail_signup(
                client,
                channel_number=110,
                instances_dir=inst_root,
                probe={
                    "observedIp": "174.196.99.42",
                    "observedAsn": "AS6167",
                    "ipRegionState": "NC",
                },
                apply=True,
                adb_runner=fake_adb,
            )
            assert prep_res["ok"] is True
            assert prep_res["applied"] is True
            assert len(prepare_posts) == 1
            dossier_path = inst_root / "ch0110" / "gmail-signup-dossier.json"
            assert dossier_path.is_file()
            assert (os.stat(dossier_path).st_mode & 0o777) == 0o600
            flat_adb = "\n".join(" ".join(c) for c in adb_cmds)
            assert "set-test-provider-location gps --location 35.060120,-80.852060" in flat_adb
            assert "android.settings.ADD_ACCOUNT_SETTINGS" in flat_adb

            # 3. seal-gmail-signup enforces 0600 on --credentials-file and writes secret-free gmail-origin-seal.json
            bad_creds = tmp_path / "creds_644.json"
            bad_creds.write_text(
                json.dumps({"email": "luca.floyd.69@gmail.com", "appPassword": "abcd efgh ijkl mnop"}),
                encoding="utf-8",
            )
            os.chmod(bad_creds, 0o644)
            err_seal = io.StringIO()
            with redirect_stderr(err_seal):
                rc_bad_seal = MOD.main(
                    [
                        "--base-url",
                        base_url,
                        "--token-file",
                        str(cred_file),
                        "--instances-dir",
                        str(inst_root),
                        "seal-gmail-signup",
                        "--channel",
                        "110",
                        "--credentials-file",
                        str(bad_creds),
                    ]
                )
            assert rc_bad_seal == 1
            assert "0600" in err_seal.getvalue()

            os.chmod(bad_creds, 0o600)
            out_seal = io.StringIO()
            with redirect_stdout(out_seal):
                rc_ok_seal = MOD.main(
                    [
                        "--base-url",
                        base_url,
                        "--token-file",
                        str(cred_file),
                        "--instances-dir",
                        str(inst_root),
                        "seal-gmail-signup",
                        "--channel",
                        "110",
                        "--credentials-file",
                        str(bad_creds),
                    ]
                )
            assert rc_ok_seal == 0
            seal_file = inst_root / "ch0110" / "gmail-origin-seal.json"
            assert seal_file.is_file()
            assert (os.stat(seal_file).st_mode & 0o777) == 0o600
            seal_text = seal_file.read_text(encoding="utf-8")
            assert "abcd" not in seal_text
            assert "174.196.99.0/24" in seal_text

            # 4. Once sealed, local verify-lock blocks subnet drift AND out-of-neighborhood (>25km) GPS drift immediately!
            with self.assertRaisesRegex(MOD.AndroidManagerError, "Immutable Origin Seal"):
                MOD.cmd_verify_lock(
                    client,
                    channel_number=110,
                    probe={
                        "deviceId": "and-ch0110",
                        "observedIp": "174.196.200.5",
                        "observedAsn": "AS6167",
                        "lat": 35.06008,
                        "lng": -80.8521,
                        "ipRegionState": "NC",
                    },
                    instances_dir=inst_root,
                )

            with self.assertRaisesRegex(MOD.AndroidManagerError, "Immutable Origin Seal"):
                MOD.cmd_verify_lock(
                    client,
                    channel_number=110,
                    probe={
                        "deviceId": "and-ch0110",
                        "observedIp": "174.196.99.88",
                        "observedAsn": "AS6167",
                        "lat": 34.9001,  # ~29km away from (35.06008, -80.8521) when combined with lng -81.0499 (still inside ballantyne bbox!)
                        "lng": -81.0499,
                        "ipRegionState": "NC",
                    },
                    instances_dir=inst_root,
                )
        finally:
            srv.shutdown()


    def test_cross_repo_sha256_parity_with_aitown(self):
        pf_root = (
            REPO_ROOT
            if (REPO_ROOT / "scripts" / "aitown_sync.py").is_file()
            else Path("/home/mikeshattuck/phone-farm/work")
        )
        at_root = (
            REPO_ROOT
            if (REPO_ROOT / "scripts" / "phone-farm-sync.py").is_file()
            else Path("/home/mikeshattuck/ai-town")
        )
        if not pf_root.is_dir() or not at_root.is_dir():
            return

        pairs = [
            (
                pf_root / "scripts" / "android_emulator_manager.py",
                at_root / "scripts" / "android_emulator_manager.py",
            ),
            (
                pf_root / "scripts" / "aitown_sync.py",
                at_root / "scripts" / "phone-farm-sync.py",
            ),
            (
                pf_root / "tests" / "test_android_emulator_manager.py",
                at_root / "tests" / "test_android_emulator_manager.py",
            ),
        ]
        for src, dst in pairs:
            assert src.is_file(), f"Missing canonical file {src}"
            assert dst.is_file(), f"Missing mirrored file {dst}"
            src_sha = hashlib.sha256(src.read_bytes()).hexdigest()
            dst_sha = hashlib.sha256(dst.read_bytes()).hexdigest()
            assert src_sha == dst_sha, f"SHA-256 drift between {src} and {dst}"


if __name__ == "__main__":
    unittest.main()
