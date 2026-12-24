#!/usr/bin/env python3
"""Unit tests for tools/mpk4_probe.py and tools/mpk4_melodee_setup.py."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
TOOLS_DIR = REPO_ROOT / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import mpk4_melodee_setup as setup_tool
import mpk4_probe as probe_tool


class SetupToolTests(unittest.TestCase):
    def test_build_melodee_preset_sysex_structure_and_7bit_clean(self):
        syx = setup_tool.build_melodee_preset_sysex(slot=0, name="MELODEE")
        self.assertEqual(len(syx), 284)
        self.assertEqual(syx[0], 0xF0)
        self.assertEqual(syx[1:8], bytes([0x47, 0x7F, 0x5D, 0x64, 0x02, 0x14, 0x00]))
        self.assertEqual(syx[283], 0xF7)
        self.assertTrue(all(b <= 0x7F for b in syx[1:-1]))

        decoded = probe_tool.decode_preset_reply(syx)
        self.assertTrue(decoded.valid)
        self.assertEqual(decoded.slot, 0)
        self.assertEqual(decoded.preset_name, "MELODEE")
        self.assertEqual(decoded.key_channel, 1)
        self.assertEqual(decoded.pad_channel, 10)
        self.assertEqual([p.note for p in decoded.pads], list(range(36, 52)))
        self.assertEqual([k.cc for k in decoded.knobs], list(range(24, 32)))

    def test_build_preset_protects_daw_and_plugin_slots(self):
        for protected_slot in (1, 2, 9, -1):
            with self.assertRaises(ValueError):
                setup_tool.build_melodee_preset_sysex(slot=protected_slot)
        for allowed_slot in (0, 3, 4, 8):
            syx = setup_tool.build_melodee_preset_sysex(slot=allowed_slot)
            self.assertEqual(syx[7], allowed_slot)

    def test_settings_merge_preserves_order_backs_up_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            sd = Path(tmp)
            melodee_dir = sd / "Melodee"
            melodee_dir.mkdir(parents=True)
            settings_path = melodee_dir / "settings"
            original = (
                "features=1\n"
                "midi_port=0\n"
                "screen=80\n"
                "pad_midi_in=0\n"
                "custom_user_key=keep_me\n"
            )
            settings_path.write_text(original, encoding="utf-8")

            updates = setup_tool.compute_settings_updates(usb_host_boot=True, tier0_fallback=True)
            setup_tool.update_sd_settings(sd, updates, dry_run=False)

            backup = melodee_dir / "settings.bak"
            self.assertTrue(backup.is_file())
            self.assertEqual(backup.read_text(encoding="utf-8"), original)

            merged = settings_path.read_text(encoding="utf-8")
            lines = merged.splitlines()
            # Existing ordering preserved for untouched keys and updated keys in-place
            self.assertEqual(lines[0], "features=1")
            self.assertEqual(lines[1], "midi_port=1")
            self.assertEqual(lines[2], "screen=80")
            self.assertEqual(lines[3], "pad_midi_in=1")
            self.assertEqual(lines[4], "custom_user_key=keep_me")
            self.assertIn("midi_in_channel=0", lines)
            self.assertIn("usb_host_boot=1", lines)
            self.assertIn("remote_channel=1", lines)
            self.assertIn("remote_play_cc=76", lines)
            self.assertIn("remote_record_cc=77", lines)
            self.assertIn("remote_preset_cc=14", lines)
            self.assertIn("remote_preset_knob=2", lines)
            self.assertIn("remote_loop_record_cc=78", lines)
            self.assertIn("remote_loop_play_cc=74", lines)
            self.assertIn("remote_loop_undo_cc=73", lines)
            self.assertIn("remote_loop_next_cc=82", lines)

            # Idempotent second run does not duplicate keys or alter settings
            setup_tool.update_sd_settings(sd, updates, dry_run=False)
            self.assertEqual(settings_path.read_text(encoding="utf-8"), merged)

    def test_controller_install_export_syx_and_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctrl_src = root / "src_ctrl" / "akai-mpk-mini-4"
            ctrl_src.mkdir(parents=True)
            (ctrl_src / "controller.json").write_text('{"api_version": 1}\n', encoding="utf-8")
            (ctrl_src / "driver.js").write_text("// driver\n", encoding="utf-8")

            sd = root / "SDCARD"
            (sd / "Melodee").mkdir(parents=True)

            # Dry run makes zero modifications
            rc_dry = setup_tool.main([
                "--sd", str(sd),
                "--controllers-src", str(ctrl_src),
                "--export-syx",
                "--dry-run",
            ])
            self.assertEqual(rc_dry, 0)
            self.assertFalse((sd / "Melodee" / "Controllers").exists())
            self.assertFalse((sd / "Melodee" / "settings").exists())
            self.assertFalse((sd / "Melodee" / "SysEx").exists())

            # Real run installs controller plugin, updates settings, exports 284B .syx
            rc = setup_tool.main([
                "--sd", str(sd),
                "--controllers-src", str(ctrl_src),
                "--export-syx",
                "--slot", "3",
                "--usb-host-boot",
            ])
            self.assertEqual(rc, 0)
            self.assertTrue((sd / "Melodee" / "Controllers" / "akai-mpk-mini-4" / "controller.json").is_file())
            self.assertTrue((sd / "Melodee" / "Controllers" / "akai-mpk-mini-4" / "driver.js").is_file())
            syx_path = sd / "Melodee" / "SysEx" / "mpk4-melodee.syx"
            self.assertTrue(syx_path.is_file())
            syx = syx_path.read_bytes()
            self.assertEqual(len(syx), 284)
            self.assertEqual(syx[7], 3)

    def test_find_melodee_sd_roots(self):
        with tempfile.TemporaryDirectory() as tmp:
            vols = Path(tmp) / "Volumes"
            (vols / "NO_MELODEE").mkdir(parents=True)
            (vols / "MPC_SD" / "Melodee").mkdir(parents=True)
            found = setup_tool.find_melodee_sd_roots([vols])
            self.assertEqual(found, [vols / "MPC_SD"])


class ProbeToolTests(unittest.TestCase):
    def test_port_classification_macos_and_linux(self):
        macos_ports = [
            "IAC Driver Bus 1",
            "MPK mini IV MIDI Port",
            "MPK mini IV DAW Port",
            "MPK mini IV Plugin Port",
            "MPK mini IV Software Control Port",
        ]
        found = probe_tool.discover_mpk4_ports(macos_ports)
        self.assertEqual(found["midi"][0], 1)
        self.assertEqual(found["daw"][0], 2)
        self.assertEqual(found["plugin"][0], 3)
        self.assertEqual(found["sw_control"][0], 4)

        linux_ports = [
            "Midi Through:Midi Through Port-0 14:0",
            "MPK mini IV:MPK mini IV MIDI 1 24:0",
            "MPK mini IV:MPK mini IV DAW Port 24:1",
            "MPK mini IV:MPK mini IV Plugin Port 24:2",
            "MPK mini IV:MPK mini IV Software Control 24:3",
        ]
        found_linux = probe_tool.discover_mpk4_ports(linux_ports)
        self.assertEqual(found_linux["midi"][0], 1)
        self.assertEqual(found_linux["daw"][0], 2)
        self.assertEqual(found_linux["plugin"][0], 3)
        self.assertEqual(found_linux["sw_control"][0], 4)

    def test_decode_device_inquiry(self):
        serial_bytes = b"AKAI000123456789"
        reply = bytes([
            0xF0, 0x7E, 0x00, 0x06, 0x02,
            0x47, 0x5D, 0x00, 0x19,
            0x00, 0x01, 0x04, 0x01,
            0x00, 0x01, 0x00, 0x00, 0x00,
            *serial_bytes,
            0xF7,
        ])
        info = probe_tool.decode_device_inquiry(reply)
        self.assertTrue(info.valid)
        self.assertTrue(info.is_mpk_mini_4)
        self.assertEqual(info.manufacturer_id, 0x47)
        self.assertEqual(info.model_id, 0x5D)
        self.assertEqual(info.family_code, 0x0019)
        self.assertEqual(info.fw_version, "v1.41")
        self.assertEqual(info.serial, "AKAI000123456789")

        bad = probe_tool.decode_device_inquiry(b"\xF0\x7E\x00\x06\x01\xF7")
        self.assertFalse(bad.valid)

    def test_decode_0x67_preset_reply(self):
        raw = bytearray(setup_tool.build_melodee_preset_sysex(slot=0, name="DAW", knob_mode=1))
        raw[4] = 0x67
        raw[7] = 1
        raw[117 + 4 : 117 + 20] = b"Cutoff".ljust(16, b"\x00")
        preset = probe_tool.decode_preset_reply(bytes(raw))
        self.assertTrue(preset.valid)
        self.assertEqual(preset.slot, 1)
        self.assertEqual(preset.slot_name, "DAW")
        self.assertEqual(preset.preset_name, "DAW")
        self.assertEqual(preset.knobs[0].cc, 24)
        self.assertEqual(preset.knobs[0].mode, 1)
        self.assertEqual(preset.knobs[0].label, "Cutoff")
        self.assertIn("Relative", preset.knobs[0].mode_name)

    def test_decode_midi_and_twos_complement(self):
        self.assertEqual(probe_tool.decode_twos_complement(1), 1)
        self.assertEqual(probe_tool.decode_twos_complement(15), 15)
        self.assertEqual(probe_tool.decode_twos_complement(127), -1)
        self.assertEqual(probe_tool.decode_twos_complement(113), -15)
        self.assertEqual(probe_tool.decode_twos_complement(0), 0)
        self.assertEqual(probe_tool.decode_twos_complement(64), 0)

        cc_msg = probe_tool.decode_midi_message([0xB0, 14, 127], port_name="MPK mini IV DAW Port", role="daw")
        self.assertEqual(cc_msg["type"], "cc")
        self.assertEqual(cc_msg["channel"], 1)
        self.assertEqual(cc_msg["cc_or_note"], 14)
        self.assertEqual(cc_msg["twos_comp_delta"], -1)

        note_msg = probe_tool.decode_midi_message([0x99, 36, 100], port_name="MPK mini IV MIDI Port", role="midi")
        self.assertEqual(note_msg["type"], "note_on")
        self.assertEqual(note_msg["channel"], 10)
        self.assertEqual(note_msg["cc_or_note"], 36)

    def test_blit_tiles_under_256_bytes_and_forbidden_sysex_blocked(self):
        tiles = probe_tool.make_blit_tiles_sysex(0, 48, 160, 16, (255, 128, 64))
        self.assertGreater(len(tiles), 1)
        for pkt in tiles:
            self.assertLessEqual(len(pkt), 256)
            self.assertEqual(pkt[0], 0xF0)
            self.assertEqual(pkt[-1], 0xF7)
            self.assertTrue(all(b <= 0x7F for b in pkt[1:-1]))

        with self.assertRaises(ValueError):
            probe_tool.validate_safe_sysex([0xF0, 0x47, 0x00, 0x5D, 0x74, 0x00, 0x00, 0xF7])
        with self.assertRaises(ValueError):
            probe_tool.validate_safe_sysex([0xF0, 0x00, 0x20, 0x6E, 0x01, 0xF7])
        with self.assertRaises(ValueError):
            probe_tool.make_program_switch_sysex(0)
        self.assertEqual(
            probe_tool.make_program_switch_sysex(1),
            bytes([0xF0, 0x47, 0x00, 0x5D, 0x62, 0x00, 0x01, 0x01, 0xF7]),
        )
        self.assertEqual(
            probe_tool.make_owner_query_sysex(),
            bytes([0xF0, 0x47, 0x00, 0x5D, 0x2D, 0x00, 0x00, 0xF7]),
        )

    def test_patch_controller_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "controller.json"
            cfg_path.write_text(
                json.dumps({
                    "api_version": 1,
                    "id": "akai-mpk-mini-4",
                    "config": {
                        "pushEncoderCcs": [14, 72],
                        "pushClickCc": 13,
                        "playCc": 76,
                        "knobBaseCc": 24,
                    },
                }),
                encoding="utf-8",
            )
            report = {
                "controls": {
                    "push_encoder_turn": {"type": "cc", "cc_or_note": 72, "events": [{"type": "cc", "cc_or_note": 72}]},
                    "push_encoder_click": {"type": "cc", "cc_or_note": 15},
                    "play_stop": {"type": "cc", "cc_or_note": 76},
                    "k1": {"type": "cc", "cc_or_note": 24},
                }
            }
            updated, changes = probe_tool.patch_controller_json(cfg_path, report)
            self.assertEqual(updated["config"]["pushEncoderCcs"], [72, 14])
            self.assertEqual(updated["config"]["pushClickCc"], 15)
            self.assertEqual(updated["config"]["playCc"], 76)
            self.assertEqual(len(changes), 2)

            # Second run with same report should produce zero changes
            _, changes_again = probe_tool.patch_controller_json(cfg_path, report)
            self.assertEqual(changes_again, [])


if __name__ == "__main__":
    unittest.main()
