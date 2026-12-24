#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "python-rtmidi>=1.5.0",
# ]
# ///
"""Automated Melodee SD card setup and MPK Mini IV 284-byte 0x64 preset exporter/pusher."""

from __future__ import annotations

import argparse
import shutil
import sys
import time
from pathlib import Path
from typing import Iterable

AKAI_MFG_ID = 0x47
MPK4_MODEL_ID = 0x5D
PRESET_SIZE = 284

DEFAULT_KNOB_LABELS = (
    "Knob 1",
    "Knob 2",
    "Knob 3",
    "Knob 4",
    "Knob 5",
    "Knob 6",
    "Knob 7",
    "Knob 8",
)

# Clean 284-byte Slot 2 (PLUGIN) base template extracted from physical MPK Mini IV hardware.
DEFAULT_PRESET_TEMPLATE: tuple[int, ...] = (
    240, 71, 127, 93, 100, 2, 20, 0,
    66, 79, 76, 68, 45, 67, 65, 82, 83, 79, 78, 0, 0, 0, 0, 0,
    0, 9, 0, 120, 3, 2, 0, 0, 1, 0, 127, 0, 1,
    36, 32, 0, 12, 41, 37, 33, 1, 12, 41, 38, 34, 2, 12, 41, 39, 35, 3, 12, 41,
    40, 36, 4, 12, 41, 41, 37, 5, 12, 41, 42, 38, 6, 12, 41, 43, 39, 7, 12, 41,
    44, 40, 8, 12, 41, 45, 41, 9, 12, 41, 46, 42, 10, 12, 41, 47, 43, 11, 12, 41,
    48, 44, 12, 12, 41, 49, 45, 13, 12, 41, 50, 46, 14, 12, 41, 51, 47, 15, 12, 41,
    24, 0, 127, 0, 67, 117, 116, 111, 102, 102, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    25, 0, 127, 0, 82, 101, 115, 111, 110, 110, 99, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    26, 0, 127, 0, 83, 117, 98, 79, 115, 99, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    27, 0, 127, 0, 67, 104, 111, 114, 117, 115, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    28, 0, 127, 0, 65, 116, 116, 97, 99, 107, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    29, 0, 127, 0, 68, 101, 99, 97, 121, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    30, 0, 127, 0, 83, 117, 115, 116, 97, 105, 110, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    31, 0, 127, 0, 82, 101, 108, 101, 97, 115, 101, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    1, 1, 2, 1, 1, 1, 247,
)

BASE_MIDI_SETTINGS: dict[str, str] = {
    "midi_port": "1",
    "midi_in_channel": "0",
    "pad_midi_in": "1",
}

TIER0_FALLBACK_SETTINGS: dict[str, str] = {
    "remote_channel": "1",
    "remote_play_cc": "76",
    "remote_record_cc": "77",
    "remote_preset_cc": "14",
    "remote_preset_knob": "2",
    "remote_loop_record_cc": "78",
    "remote_loop_play_cc": "74",
    "remote_loop_undo_cc": "73",
    "remote_loop_next_cc": "82",
}


def build_melodee_preset_sysex(
    slot: int = 0,
    name: str = "MELODEE",
    knob_labels: Iterable[str] = DEFAULT_KNOB_LABELS,
    knob_mode: int = 0,
    pad_color: int = 41,
) -> bytes:
    """Build a 284-byte 0x64 SysEx preset for MPK Mini IV (slot 0=RAM or 3..8=USER1..USER6)."""
    if slot != 0 and not (3 <= slot <= 8):
        raise ValueError(f"Slot {slot} is not writable; use 0 (RAM) or 3..8 (USER1..USER6) to protect DAW/PLUGIN slots")
    if knob_mode not in (0, 1):
        raise ValueError(f"Unsupported knob_mode={knob_mode}; expected 0 (Absolute) or 1 (Relative)")

    pkt = bytearray(DEFAULT_PRESET_TEMPLATE)
    pkt[0] = 0xF0
    pkt[1] = AKAI_MFG_ID
    pkt[2] = 0x7F
    pkt[3] = MPK4_MODEL_ID
    pkt[4] = 0x64
    pkt[5] = 0x02
    pkt[6] = 0x14
    pkt[7] = slot & 0x7F

    # Preset name (bytes 8..23, 16-byte null-padded 7-bit ASCII)
    name_bytes = [ord(c) & 0x7F for c in name[:16]]
    for i in range(16):
        pkt[8 + i] = name_bytes[i] if i < len(name_bytes) else 0x00

    # Ch 1 keys (0-indexed 0), Ch 10 pads (0-indexed 9)
    pkt[24] = 0x00
    pkt[25] = 0x09

    # 16 Pads at offset 37 + p*5: Notes 36..51, PC 32..47, CC 0..15, Mode 12, Color
    color_7bit = pad_color & 0x7F
    for p in range(16):
        off = 37 + p * 5
        pkt[off] = 36 + p
        pkt[off + 1] = 32 + p
        pkt[off + 2] = p
        pkt[off + 3] = 12
        pkt[off + 4] = color_7bit

    # 8 Knobs at offset 117 + k*20: CC 24..31, Min 0, Max 127, Mode, 16-byte label
    labels = list(knob_labels)
    for k in range(8):
        off = 117 + k * 20
        pkt[off] = 24 + k
        pkt[off + 1] = 0x00
        pkt[off + 2] = 0x7F
        pkt[off + 3] = knob_mode & 0x7F
        lbl = labels[k] if k < len(labels) else f"Knob {k + 1}"
        lbl_bytes = [ord(c) & 0x7F for c in lbl[:16]]
        for n in range(16):
            pkt[off + 4 + n] = lbl_bytes[n] if n < len(lbl_bytes) else 0x00

    pkt[283] = 0xF7
    assert len(pkt) == PRESET_SIZE
    for b in pkt[1:-1]:
        if b > 0x7F:
            raise ValueError(f"Non-7-bit byte 0x{b:02X} generated in preset")
    return bytes(pkt)


def merge_settings_text(existing_text: str, updates: dict[str, str]) -> str:
    """Merge key=value updates into Melodee/settings text, preserving unrelated keys and ordering."""
    lines = existing_text.splitlines() if existing_text else []
    remaining = dict(updates)
    out_lines: list[str] = []

    for line in lines:
        if "=" in line and not line.lstrip().startswith("#"):
            key, _ = line.split("=", 1)
            if key in remaining:
                out_lines.append(f"{key}={remaining.pop(key)}")
                continue
        out_lines.append(line)

    for key, val in remaining.items():
        out_lines.append(f"{key}={val}")

    return "\n".join(out_lines) + ("\n" if out_lines else "")


def find_melodee_sd_roots(search_roots: Iterable[Path] | None = None) -> list[Path]:
    """Find mounted SD card directories containing a Melodee/ folder."""
    roots = list(search_roots) if search_roots is not None else [Path("/Volumes"), Path("/media"), Path("/run/media")]
    candidates: list[Path] = []
    for base in roots:
        if not base.is_dir():
            continue
        for entry in sorted(base.iterdir()):
            if not entry.is_dir():
                continue
            if (entry / "Melodee").is_dir():
                candidates.append(entry)
            elif base.name == "media":
                # /media/<user>/<volume>/Melodee or /run/media/<user>/<volume>/Melodee
                for sub in sorted(entry.iterdir()):
                    if sub.is_dir() and (sub / "Melodee").is_dir():
                        candidates.append(sub)
    return candidates


def resolve_sd_path(sd_arg: Path | None) -> Path:
    if sd_arg is not None:
        return sd_arg
    found = find_melodee_sd_roots()
    if len(found) == 1:
        return found[0]
    if not found:
        raise FileNotFoundError("No mounted SD card with a Melodee/ directory found; pass --sd <path>")
    raise RuntimeError(f"Multiple Melodee SD cards found ({', '.join(str(p) for p in found)}); pass --sd <path>")


def compute_settings_updates(usb_host_boot: bool, tier0_fallback: bool) -> dict[str, str]:
    updates = dict(BASE_MIDI_SETTINGS)
    if usb_host_boot:
        updates["usb_host_boot"] = "1"
    if tier0_fallback:
        updates.update(TIER0_FALLBACK_SETTINGS)
    return updates


def install_controller_plugin(src_dir: Path, sd_root: Path, dry_run: bool = False) -> Path:
    if not src_dir.is_dir():
        raise FileNotFoundError(f"Controller plugin directory not found: {src_dir}")
    dest_dir = sd_root / "Melodee" / "Controllers" / src_dir.name
    if dry_run:
        print(f"[dry-run] Copy controller plugin: {src_dir} -> {dest_dir}")
        return dest_dir
    dest_dir.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src_dir, dest_dir, dirs_exist_ok=True)
    print(f"Installed controller plugin: {dest_dir}")
    return dest_dir


def update_sd_settings(sd_root: Path, updates: dict[str, str], dry_run: bool = False) -> Path:
    melodee_dir = sd_root / "Melodee"
    settings_path = melodee_dir / "settings"
    backup_path = melodee_dir / "settings.bak"
    existing = settings_path.read_text(encoding="utf-8") if settings_path.is_file() else ""
    merged = merge_settings_text(existing, updates)

    if dry_run:
        if settings_path.is_file() and merged != existing:
            print(f"[dry-run] Back up {settings_path} -> {backup_path}")
        print(f"[dry-run] Write {settings_path} with updates: {updates}")
        return settings_path

    melodee_dir.mkdir(parents=True, exist_ok=True)
    if settings_path.is_file() and merged != existing:
        shutil.copy2(settings_path, backup_path)
        print(f"Backed up existing settings to {backup_path}")
    settings_path.write_text(merged, encoding="utf-8")
    print(f"Updated settings: {settings_path}")
    return settings_path


def export_syx_file(dest_path: Path, preset_bytes: bytes, dry_run: bool = False) -> Path:
    if dry_run:
        print(f"[dry-run] Write 284-byte SysEx preset -> {dest_path}")
        return dest_path
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dest_path.write_bytes(preset_bytes)
    print(f"Exported 284-byte SysEx preset: {dest_path}")
    return dest_path


def push_sysex_to_device(preset_bytes: bytes, dry_run: bool = False) -> str:
    if dry_run:
        slot = preset_bytes[7]
        print(f"[dry-run] Send {len(preset_bytes)}-byte 0x64 SysEx to MPK mini IV Software Control Port (slot={slot})")
        return "dry-run"
    import rtmidi  # lazy import so SD-card setup works with stdlib alone

    midi_out = rtmidi.MidiOut()
    port_idx = None
    port_name = ""
    for idx in range(midi_out.get_port_count()):
        name = midi_out.get_port_name(idx)
        low = name.lower()
        if "mpk" in low and ("software control" in low or "sw control" in low):
            port_idx = idx
            port_name = name
            break
    if port_idx is None:
        raise RuntimeError("MPK mini IV Software Control Port not found; is the keyboard connected?")
    midi_out.open_port(port_idx)
    try:
        midi_out.send_message(list(preset_bytes))
        time.sleep(0.08)
    finally:
        midi_out.close_port()
    print(f"Pushed {len(preset_bytes)}-byte 0x64 preset (slot={preset_bytes[7]}) to {port_name}")
    return port_name


def build_arg_parser() -> argparse.ArgumentParser:
    default_controllers_src = Path(__file__).resolve().parents[1] / "controllers" / "akai-mpk-mini-4"
    parser = argparse.ArgumentParser(description="Configure a Melodee SD card and/or MPK Mini IV for Melodee OS.")
    parser.add_argument("--sd", type=Path, help="Path to mounted SD card root (auto-detected if omitted).")
    parser.add_argument("--controllers-src", type=Path, default=default_controllers_src, help="Path to controllers/akai-mpk-mini-4.")
    parser.add_argument("--usb-host-boot", action="store_true", help="Enable usb_host_boot=1 in Melodee/settings.")
    parser.add_argument("--tier0-fallback", action="store_true", help="Also configure remote_*_cc fallback keys in Melodee/settings.")
    parser.add_argument("--export-syx", action="store_true", help="Write 284-byte mpk4-melodee.syx into <SD>/Melodee/SysEx/.")
    parser.add_argument("--syx-out", type=Path, help="Optional explicit path for --export-syx output.")
    parser.add_argument("--slot", type=int, default=0, help="Preset slot for --export-syx (0=RAM, 3..8=USER1..USER6).")
    parser.add_argument("--push-ram", action="store_true", help="Push 284-byte 0x64 preset to MPK Mini IV Active RAM (slot 0).")
    parser.add_argument("--push-flash", type=int, metavar="SLOT", help="Push 284-byte 0x64 preset to MPK Mini IV User slot 3..8.")
    parser.add_argument("--dry-run", action="store_true", help="Print planned changes without writing files or sending MIDI.")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)

    if args.push_flash is not None and not (3 <= args.push_flash <= 8):
        print("Error: --push-flash slot must be 3..8 (USER1..USER6); Slots 1 (DAW) and 2 (PLUGIN) are protected.", file=sys.stderr)
        return 2

    need_sd = bool(args.sd is not None or (not args.push_ram and args.push_flash is None and args.syx_out is None))
    sd_root: Path | None = None
    if need_sd or args.export_syx and args.syx_out is None:
        sd_root = resolve_sd_path(args.sd)

    if sd_root is not None:
        install_controller_plugin(args.controllers_src, sd_root, dry_run=args.dry_run)
        updates = compute_settings_updates(usb_host_boot=args.usb_host_boot, tier0_fallback=args.tier0_fallback)
        update_sd_settings(sd_root, updates, dry_run=args.dry_run)

    if args.export_syx or args.syx_out is not None:
        preset = build_melodee_preset_sysex(slot=args.slot)
        syx_dest = args.syx_out if args.syx_out is not None else (sd_root / "Melodee" / "SysEx" / "mpk4-melodee.syx")  # type: ignore[operator]
        export_syx_file(syx_dest, preset, dry_run=args.dry_run)

    if args.push_ram:
        push_sysex_to_device(build_melodee_preset_sysex(slot=0), dry_run=args.dry_run)

    if args.push_flash is not None:
        push_sysex_to_device(build_melodee_preset_sysex(slot=args.push_flash), dry_run=args.dry_run)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
