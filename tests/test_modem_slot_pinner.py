from __future__ import annotations

import importlib.util
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "modem_slot_pinner", REPO_ROOT / "scripts" / "modem_slot_pinner.py"
)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


class ModemSlotPinnerTests(unittest.TestCase):
    def test_iccid_verification_and_udev_rules_enforce_l3(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            # Refuses secret flags on CLI argv
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(
                    MOD.main(["--iccid=89014103211118910720", "discover"]), 2
                )

            expected_iccid = "89014103211118910720"
            other_iccid = "89014103211118999999"

            ok = MOD.verify_modem_iccid_for_channel(
                channel_number=110,
                expected_iccid=expected_iccid,
                tty_path="/dev/ttyUSB0",
                at_runner=lambda _tty, _cmd: f"+CCID: {expected_iccid}\r\nOK\r\n",
            )
            self.assertIs(ok["verified"], True)
            self.assertEqual(ok["maskedIccid"], "8901************0720")

            # Swapped USB modem -> fail-closed L3 error
            with self.assertRaisesRegex(MOD.ModemPinError, "ICCID mismatch"):
                MOD.verify_modem_iccid_for_channel(
                    channel_number=110,
                    expected_iccid=expected_iccid,
                    tty_path="/dev/ttyUSB0",
                    at_runner=lambda _tty, _cmd: f"+QCCID: {other_iccid}\r\nOK\r\n",
                )

            # Generates deterministic udev symlink rules
            rules = MOD.generate_udev_rules(
                [
                    {"channelNumber": 110, "usbSerial": "EC25AF-00110"},
                    {"channelNumber": 111, "usbSerial": "EC25AF-00111"},
                ]
            )
            self.assertIn(
                'ATTRS{serial}=="EC25AF-00110", SYMLINK+="aitown-modem-ch0110"', rules
            )
            self.assertIn(
                'ATTRS{serial}=="EC25AF-00111", SYMLINK+="aitown-modem-ch0111"', rules
            )

            # 0600 enforcement on --iccid-file
            bad_file = tmp_path / "iccid.txt"
            bad_file.write_text(expected_iccid, encoding="utf-8")
            os.chmod(bad_file, 0o644)
            err2 = io.StringIO()
            with redirect_stderr(err2):
                self.assertEqual(
                    MOD.main(
                        [
                            "verify-slot",
                            "--channel",
                            "110",
                            "--tty",
                            "/dev/ttyUSB0",
                            "--iccid-file",
                            str(bad_file),
                        ]
                    ),
                    1,
                )
            self.assertIn("0600", err2.getvalue())


if __name__ == "__main__":
    unittest.main()
