#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "python-rtmidi>=1.5.0",
# ]
# ///
"""Hardware probe, control verifier, OLED/LED tester, and controller.json patcher for Akai MPK Mini IV (MK4)."""

from __future__ import annotations

import argparse
import json
import sys
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

AKAI_MFG_ID = 0x47
MPK4_MODEL_ID = 0x5D
MPK4_FAMILY_CODE = 0x0019
PRESET_SIZE = 284
FORBIDDEN_SYSEX_CMDS = frozenset({0x74})  # 0x74 enters firmware update bootloader
FORBIDDEN_SYSEX_PREFIXES = (
    bytes([0xF0, 0x00, 0x20, 0x6E]),  # inMusic factory test / erase
)

ROLE_LABELS = {
    "midi": "MIDI Port",
    "daw": "DAW Port",
    "plugin": "Plugin Port",
    "sw_control": "Software Control Port",
    "din": "DIN Port",
}

SLOT_NAMES = {
    0: "Active RAM",
    1: "DAW",
    2: "PLUGIN",
    3: "USER1",
    4: "USER2",
    5: "USER3",
    6: "USER4",
    7: "USER5",
    8: "USER6",
}


def validate_safe_sysex(packet: bytes | list[int]) -> bytes:
    """Validate SysEx framing, 7-bit payload cleanliness, and forbidden command safety."""
    raw = bytes(packet)
    if len(raw) < 4 or raw[0] != 0xF0 or raw[-1] != 0xF7:
        raise ValueError("Invalid SysEx framing (must start with 0xF0 and end with 0xF7)")
    for prefix in FORBIDDEN_SYSEX_PREFIXES:
        if raw.startswith(prefix):
            raise ValueError(f"Refusing to send forbidden factory/erase SysEx prefix: {prefix.hex(' ')}")
    if len(raw) >= 5 and raw[1] == AKAI_MFG_ID and raw[3] == MPK4_MODEL_ID and raw[4] in FORBIDDEN_SYSEX_CMDS:
        raise ValueError(f"Refusing to send forbidden Akai SysEx command 0x{raw[4]:02X}")
    for idx, b in enumerate(raw[1:-1], start=1):
        if b > 0x7F:
            raise ValueError(f"Non-7-bit byte 0x{b:02X} at SysEx offset {idx}")
    return raw


def classify_mpk4_port(port_name: str) -> str | None:
    """Classify a MIDI port name into an MPK Mini IV port role, or None if unrelated."""
    low = port_name.lower()
    if "mpk" not in low or ("mini" not in low and "mk4" not in low):
        return None
    if "software control" in low or "sw control" in low or "sw_control" in low:
        return "sw_control"
    if "plugin" in low:
        return "plugin"
    if "daw" in low:
        return "daw"
    if "din" in low:
        return "din"
    if "midi" in low:
        return "midi"
    return "unknown"


def discover_mpk4_ports(port_names: list[str]) -> dict[str, tuple[int, str]]:
    """Map port roles ('midi', 'daw', 'plugin', 'sw_control', 'din') to (index, name)."""
    found: dict[str, tuple[int, str]] = {}
    mpk_unknown: list[tuple[int, str]] = []
    for idx, name in enumerate(port_names):
        role = classify_mpk4_port(name)
        if role is None:
            continue
        if role == "unknown":
            mpk_unknown.append((idx, name))
        elif role not in found:
            found[role] = (idx, name)
    fallback_order = ("midi", "daw", "plugin", "sw_control", "din")
    for (idx, name), role in zip(mpk_unknown, fallback_order):
        found.setdefault(role, (idx, name))
    return found


@dataclass
class DeviceInquiry:
    valid: bool
    device_id: int = 0
    manufacturer_id: int = 0
    model_id: int = 0
    family_code: int = 0
    fw_raw: tuple[int, int, int, int] = (0, 0, 0, 0)
    fw_version: str = "unknown"
    sysex_device_id: int = 0
    hw_rev: tuple[int, int, int, int] = (0, 0, 0, 0)
    serial: str = ""
    raw_hex: str = ""

    @property
    def is_mpk_mini_4(self) -> bool:
        return self.valid and self.manufacturer_id == AKAI_MFG_ID and self.model_id == MPK4_MODEL_ID


def make_device_inquiry() -> bytes:
    return bytes([0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7])


def decode_device_inquiry(data: bytes | list[int]) -> DeviceInquiry:
    """Decode a Universal Device Inquiry reply (F0 7E <dev> 06 02 ... F7)."""
    raw = bytes(data)
    if len(raw) < 15 or raw[0] != 0xF0 or raw[1] != 0x7E or raw[3] != 0x06 or raw[4] != 0x02 or raw[-1] != 0xF7:
        return DeviceInquiry(valid=False, raw_hex=raw.hex(" "))

    fw_raw = (raw[9], raw[10], raw[11], raw[12])
    major = fw_raw[0] * 10 + fw_raw[1]
    minor = fw_raw[2] * 10 + fw_raw[3]
    hw_rev = tuple(raw[14 + i] if (14 + i) < len(raw) - 1 else 0 for i in range(4))
    serial = ""
    if len(raw) >= 35:
        serial = bytes(b & 0x7F for b in raw[18:34]).decode("ascii", errors="replace").rstrip("\x00 ")

    return DeviceInquiry(
        valid=True,
        device_id=raw[2],
        manufacturer_id=raw[5],
        model_id=raw[6],
        family_code=(raw[7] << 8) | raw[8],
        fw_raw=fw_raw,
        fw_version=f"v{major}.{minor:02d}",
        sysex_device_id=raw[13] if len(raw) > 13 else raw[2],
        hw_rev=hw_rev,  # type: ignore[arg-type]
        serial=serial,
        raw_hex=raw.hex(" "),
    )


@dataclass
class PadDescriptor:
    index: int
    note: int
    pc: int
    cc: int
    mode: int
    color: int


@dataclass
class KnobDescriptor:
    index: int
    cc: int
    min_val: int
    max_val: int
    mode: int
    label: str

    @property
    def mode_name(self) -> str:
        return "Relative (2s-comp)" if self.mode == 1 else f"Absolute ({self.mode})" if self.mode == 0 else f"Mode({self.mode})"


@dataclass
class PresetDump:
    valid: bool
    slot: int = 0
    slot_name: str = ""
    preset_name: str = ""
    key_channel: int = 1
    pad_channel: int = 10
    octave: int = 0
    tempo: int = 120
    pads: list[PadDescriptor] = field(default_factory=list)
    knobs: list[KnobDescriptor] = field(default_factory=list)
    raw_hex: str = ""


def make_preset_query(slot: int) -> bytes:
    if not 0 <= slot <= 16:
        raise ValueError(f"Invalid preset slot {slot}; expected 0..16")
    return bytes([0xF0, AKAI_MFG_ID, 0x7F, MPK4_MODEL_ID, 0x66, 0x00, 0x00, slot & 0x7F, 0xF7])


def decode_preset_reply(data: bytes | list[int]) -> PresetDump:
    """Decode a 284-byte MPK Mini IV 0x67 (or 0x64) preset packet."""
    raw = bytes(data)
    if (
        len(raw) != PRESET_SIZE
        or raw[0] != 0xF0
        or raw[1] != AKAI_MFG_ID
        or raw[3] != MPK4_MODEL_ID
        or raw[4] not in (0x67, 0x64)
        or raw[-1] != 0xF7
    ):
        return PresetDump(valid=False, raw_hex=raw.hex(" "))

    slot = raw[7]
    preset_name = bytes(b & 0x7F for b in raw[8:24]).split(b"\x00", 1)[0].decode("ascii", errors="replace").strip()
    key_channel = (raw[24] & 0x0F) + 1
    pad_channel = (raw[25] & 0x0F) + 1
    octave = raw[26]
    tempo = raw[27]

    pads: list[PadDescriptor] = []
    for p in range(16):
        off = 37 + p * 5
        pads.append(
            PadDescriptor(
                index=p,
                note=raw[off],
                pc=raw[off + 1],
                cc=raw[off + 2],
                mode=raw[off + 3],
                color=raw[off + 4],
            )
        )

    knobs: list[KnobDescriptor] = []
    for k in range(8):
        off = 117 + k * 20
        label = bytes(b & 0x7F for b in raw[off + 4 : off + 20]).split(b"\x00", 1)[0].decode("ascii", errors="replace").strip()
        knobs.append(
            KnobDescriptor(
                index=k,
                cc=raw[off],
                min_val=raw[off + 1],
                max_val=raw[off + 2],
                mode=raw[off + 3],
                label=label,
            )
        )

    return PresetDump(
        valid=True,
        slot=slot,
        slot_name=SLOT_NAMES.get(slot, f"SLOT_{slot}"),
        preset_name=preset_name,
        key_channel=key_channel,
        pad_channel=pad_channel,
        octave=octave,
        tempo=tempo,
        pads=pads,
        knobs=knobs,
        raw_hex=raw.hex(" "),
    )


def decode_twos_complement(value: int) -> int:
    """Decode a 7-bit 2's-complement relative encoder step (1..63 -> +n, 65..127 -> n-128)."""
    v = value & 0x7F
    if v == 0 or v == 64:
        return 0
    return v if v < 64 else v - 128


def decode_midi_message(data: list[int] | bytes, port_name: str = "", role: str = "") -> dict[str, Any]:
    """Decode a raw MIDI packet into structured control-probe fields."""
    raw = bytes(data)
    if not raw:
        return {"port": port_name, "role": role, "type": "empty", "raw_hex": ""}
    status = raw[0]
    if status == 0xF0:
        cmd = raw[4] if len(raw) >= 5 and raw[1] == AKAI_MFG_ID and raw[3] == MPK4_MODEL_ID else None
        return {
            "port": port_name,
            "role": role,
            "channel": None,
            "type": "sysex",
            "cc_or_note": cmd,
            "values": list(raw),
            "raw_hex": raw.hex(" "),
        }
    msg_type_nibble = status & 0xF0
    channel = (status & 0x0F) + 1
    d1 = raw[1] if len(raw) > 1 else 0
    d2 = raw[2] if len(raw) > 2 else 0
    if msg_type_nibble == 0x90:
        mtype = "note_on" if d2 > 0 else "note_off"
        return {"port": port_name, "role": role, "channel": channel, "type": mtype, "cc_or_note": d1, "values": [d2], "raw_hex": raw.hex(" ")}
    if msg_type_nibble == 0x80:
        return {"port": port_name, "role": role, "channel": channel, "type": "note_off", "cc_or_note": d1, "values": [d2], "raw_hex": raw.hex(" ")}
    if msg_type_nibble == 0xB0:
        return {
            "port": port_name,
            "role": role,
            "channel": channel,
            "type": "cc",
            "cc_or_note": d1,
            "values": [d2],
            "twos_comp_delta": decode_twos_complement(d2),
            "raw_hex": raw.hex(" "),
        }
    if msg_type_nibble == 0xC0:
        return {"port": port_name, "role": role, "channel": channel, "type": "program_change", "cc_or_note": d1, "values": [d1], "raw_hex": raw.hex(" ")}
    if msg_type_nibble == 0xE0:
        bend = d1 | (d2 << 7)
        return {"port": port_name, "role": role, "channel": channel, "type": "pitch_bend", "cc_or_note": None, "values": [bend], "raw_hex": raw.hex(" ")}
    return {"port": port_name, "role": role, "channel": channel, "type": f"0x{status:02X}", "cc_or_note": d1, "values": [d2], "raw_hex": raw.hex(" ")}


def rgb8_to_565_parts(r: int, g: int, b: int) -> tuple[int, int, int]:
    return (r >> 3) & 0x1F, (g >> 2) & 0x3F, (b >> 3) & 0x1F


def make_mode_select_sysex(mode: int, dev_id: int = 0x00) -> bytes:
    return validate_safe_sysex([0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x3A, 0x00, 0x01, mode & 0x7F, 0xF7])


def make_program_switch_sysex(slot_one_based: int, dev_id: int = 0x00) -> bytes:
    """Switch active hardware slot via 0x62 (1=DAW, 2=PLUGIN, 3..8=USER1..USER6)."""
    if not 1 <= slot_one_based <= 8:
        raise ValueError(f"0x62 slot must be 1..8 (1=DAW, 2=PLUGIN); got {slot_one_based}")
    return validate_safe_sysex([0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x62, 0x00, 0x01, slot_one_based & 0x7F, 0xF7])


def make_owner_query_sysex(dev_id: int = 0x00) -> bytes:
    """Query active mode/owner via 0x2D (replies 2D 00 01 00=DAW or 2D 00 01 01=PLUGIN)."""
    return validate_safe_sysex([0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x2D, 0x00, 0x00, 0xF7])


def make_screen_owner_sysex(owner_type: int, uuid16: str = "MELODEE-PROBE-01", dev_id: int = 0x00) -> bytes:
    ident = uuid16.encode("ascii", errors="replace")[:16].ljust(16, b" ")
    return validate_safe_sysex([0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x1C, 0x00, 0x11, owner_type & 0x7F, *(b & 0x7F for b in ident), 0xF7])


def make_heartbeat_sysex(owner_type: int, uuid16: str = "MELODEE-PROBE-01", dev_id: int = 0x00) -> bytes:
    ident = uuid16.encode("ascii", errors="replace")[:16].ljust(16, b" ")
    return validate_safe_sysex([0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x19, 0x00, 0x11, owner_type & 0x7F, *(b & 0x7F for b in ident), 0xF7])


def make_line_format_sysex(
    line: int,
    align: int,
    fg: tuple[int, int, int],
    bg: tuple[int, int, int],
    layout: int = 2,
    dev_id: int = 0x00,
) -> bytes:
    fg5, fg6, fgb5 = rgb8_to_565_parts(*fg)
    bg5, bg6, bgb5 = rgb8_to_565_parts(*bg)
    return validate_safe_sysex([
        0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x14, 0x00, 0x09,
        layout & 0x03, line & 0x07, align & 0x03,
        fg5, fg6, fgb5, bg5, bg6, bgb5, 0xF7,
    ])


def make_line_text_sysex(line: int, text: str, layout: int = 2, dev_id: int = 0x00) -> bytes:
    clean = [ord(c) & 0x7F for c in text[:31]]
    payload = [layout & 0x03, line & 0x07, *clean, 0x00]
    return validate_safe_sysex([
        0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x10,
        (len(payload) >> 7) & 0x7F, len(payload) & 0x7F, *payload, 0xF7,
    ])


def make_blit_tiles_sysex(
    x: int,
    y: int,
    w: int,
    h: int,
    rgb: tuple[int, int, int],
    tile_w: int = 16,
    tile_h: int = 4,
    dev_id: int = 0x00,
) -> list[bytes]:
    """Build <=256-byte tiled 0x71 blit packets for a solid rectangle."""
    r5, g6, b5 = rgb8_to_565_parts(*rgb)
    packets: list[bytes] = []
    for ty in range(0, h, tile_h):
        th = min(tile_h, h - ty)
        for tx in range(0, w, tile_w):
            tw = min(tile_w, w - tx)
            payload_len = 8 + tw * th * 3
            pkt = [
                0xF0, AKAI_MFG_ID, dev_id & 0x7F, MPK4_MODEL_ID, 0x71,
                (payload_len >> 7) & 0x7F, payload_len & 0x7F,
                ((x + tx) >> 7) & 0x7F, (x + tx) & 0x7F,
                ((y + ty) >> 7) & 0x7F, (y + ty) & 0x7F,
                (tw >> 7) & 0x7F, tw & 0x7F,
                (th >> 7) & 0x7F, th & 0x7F,
            ]
            pkt.extend([r5, g6, b5] * (tw * th))
            pkt.append(0xF7)
            packets.append(validate_safe_sysex(pkt))
    return packets


CONTROL_PROMPTS: list[tuple[str, str, str]] = [
    ("push_encoder_turn", "Turn the main Push-Encoder clockwise then counter-clockwise", "cc"),
    ("push_encoder_click", "Click (press) the main Push-Encoder", "cc"),
    ("minus", "Press the '-' button", "cc"),
    ("plus", "Press the '+' button", "cc"),
    ("shift", "Press and release SHIFT", "cc"),
    ("bank_ab", "Press BANK A/B", "cc"),
    ("play_stop", "Press PLAY/STOP", "cc"),
    ("record", "Press RECORD", "cc"),
    ("overdub", "Press OVERDUB / STOP (or wait to skip if your unit doesn't have one)", "cc"),
    ("loop", "Press LOOP", "cc"),
    ("undo", "Press UNDO", "cc"),
    ("tap_tempo", "Press TAP TEMPO", "cc"),
    ("k1", "Turn Knob K1", "cc"),
    ("pad_1", "Hit Pad 1", "note_on"),
]

# Maps captured probe control names to controller.json config keys.
CONTROLLER_CONFIG_KEY_MAP = {
    "push_encoder_click": "pushClickCc",
    "minus": "minusCc",
    "plus": "plusCc",
    "shift": "shiftCc",
    "bank_ab": "bankAbCc",
    "play_stop": "playCc",
    "record": "recordCc",
    "overdub": "overdubCc",
    "loop": "loopCc",
    "undo": "undoCc",
    "tap_tempo": "tapTempoCc",
    "k1": "knobBaseCc",
}


def patch_controller_json(controller_json_path: Path, report: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Update CC mappings in controller.json from a probe report; returns (updated_obj, changes)."""
    data = json.loads(controller_json_path.read_text(encoding="utf-8"))
    config = data.setdefault("config", {})
    controls = report.get("controls", {})
    changes: list[str] = []

    push_turn = controls.get("push_encoder_turn")
    if isinstance(push_turn, dict):
        ccs = []
        for ev in push_turn.get("events", []):
            if ev.get("type") == "cc" and isinstance(ev.get("cc_or_note"), int) and ev["cc_or_note"] not in ccs:
                ccs.append(ev["cc_or_note"])
        if not ccs and isinstance(push_turn.get("cc_or_note"), int):
            ccs = [push_turn["cc_or_note"]]
        if ccs:
            existing = list(config.get("pushEncoderCcs", []))
            merged = ccs + [c for c in existing if c not in ccs]
            if merged != existing:
                config["pushEncoderCcs"] = merged
                changes.append(f"pushEncoderCcs: {existing} -> {merged}")

    for probe_key, cfg_key in CONTROLLER_CONFIG_KEY_MAP.items():
        entry = controls.get(probe_key)
        if not isinstance(entry, dict):
            continue
        cc_val = entry.get("cc_or_note")
        if entry.get("type") == "cc" and isinstance(cc_val, int):
            old_val = config.get(cfg_key)
            if old_val != cc_val:
                config[cfg_key] = cc_val
                changes.append(f"{cfg_key}: {old_val} -> {cc_val}")

    if changes:
        controller_json_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return data, changes


def _open_rtmidi_ports():
    import rtmidi  # lazy import so pure helpers work without python-rtmidi

    probe_in = rtmidi.MidiIn()
    probe_out = rtmidi.MidiOut()
    in_names = [probe_in.get_port_name(i) for i in range(probe_in.get_port_count())]
    out_names = [probe_out.get_port_name(i) for i in range(probe_out.get_port_count())]
    return rtmidi, in_names, out_names


def print_port_listing() -> int:
    _, in_names, out_names = _open_rtmidi_ports()
    in_map = {idx: role for role, (idx, _) in discover_mpk4_ports(in_names).items()}
    out_map = {idx: role for role, (idx, _) in discover_mpk4_ports(out_names).items()}
    print("MIDI IN ports:")
    for idx, name in enumerate(in_names):
        tag = f"  [MPK4: {in_map[idx]}]" if idx in in_map else ""
        print(f"  [{idx}] {name}{tag}")
    if not in_names:
        print("  (none)")
    print("MIDI OUT ports:")
    for idx, name in enumerate(out_names):
        tag = f"  [MPK4: {out_map[idx]}]" if idx in out_map else ""
        print(f"  [{idx}] {name}{tag}")
    if not out_names:
        print("  (none)")
    return 0


def _drain_in(midi_in) -> None:
    while midi_in.get_message() is not None:
        pass


def _query_sysex_reply(midi_in, midi_out, request: bytes, predicate, timeout_s: float = 0.6) -> bytes | None:
    _drain_in(midi_in)
    midi_out.send_message(list(validate_safe_sysex(request)))
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        msg = midi_in.get_message()
        if msg is not None:
            raw = bytes(msg[0])
            if predicate(raw):
                return raw
        time.sleep(0.01)
    return None


def run_inquiry_and_slots(rtmidi, in_ports: dict[str, tuple[int, str]], out_ports: dict[str, tuple[int, str]]) -> dict[str, Any]:
    inquiry_result: DeviceInquiry | None = None
    # FW v1.43 replies to Universal Device Inquiry on Software Control Port (0 replies on Plugin Port).
    for role in ("sw_control", "plugin", "midi", "daw"):
        if role not in in_ports or role not in out_ports:
            continue
        mi = rtmidi.MidiIn()
        mo = rtmidi.MidiOut()
        mi.open_port(in_ports[role][0])
        mo.open_port(out_ports[role][0])
        mi.ignore_types(False, True, True)
        try:
            reply = _query_sysex_reply(
                mi,
                mo,
                make_device_inquiry(),
                lambda raw: len(raw) >= 15 and raw[:2] == b"\xF0\x7E" and raw[3:5] == b"\x06\x02",
            )
            if reply:
                inquiry_result = decode_device_inquiry(reply)
                break
        finally:
            mi.close_port()
            mo.close_port()

    if inquiry_result:
        print(
            f"Device Inquiry: mfg=0x{inquiry_result.manufacturer_id:02X} model=0x{inquiry_result.model_id:02X} "
            f"family=0x{inquiry_result.family_code:04X} fw={inquiry_result.fw_version} serial={inquiry_result.serial!r}"
        )
    else:
        print("Device Inquiry: no reply received")

    slots_out: dict[str, Any] = {}
    if "sw_control" in in_ports and "sw_control" in out_ports:
        mi = rtmidi.MidiIn()
        mo = rtmidi.MidiOut()
        mi.open_port(in_ports["sw_control"][0])
        mo.open_port(out_ports["sw_control"][0])
        mi.ignore_types(False, True, True)
        try:
            for slot in (0, 1, 2, 3):
                reply = _query_sysex_reply(
                    mi,
                    mo,
                    make_preset_query(slot),
                    lambda raw: len(raw) == PRESET_SIZE and raw[4] == 0x67,
                    timeout_s=0.8,
                )
                if reply:
                    preset = decode_preset_reply(reply)
                    slots_out[str(slot)] = asdict(preset)
                    knob_summary = ", ".join(f"K{k.index+1}:CC{k.cc}[{k.mode_name}]={k.label}" for k in preset.knobs)
                    pad_notes = [p.note for p in preset.pads[:8]]
                    print(
                        f"Slot {slot} ({preset.slot_name}): name={preset.preset_name!r} "
                        f"keyCh={preset.key_channel} padCh={preset.pad_channel} pads1..8={pad_notes}\n"
                        f"  knobs: {knob_summary}"
                    )
                else:
                    print(f"Slot {slot} ({SLOT_NAMES.get(slot, slot)}): no 284-byte 0x67 reply")
        finally:
            mi.close_port()
            mo.close_port()
    else:
        print("Software Control Port not detected; skipping 0x66 preset slot queries.")

    return {
        "inquiry": asdict(inquiry_result) if inquiry_result else None,
        "slots": slots_out,
    }


def _query_active_slot(rtmidi, in_ports: dict[str, tuple[int, str]], out_ports: dict[str, tuple[int, str]], dev_id: int) -> int | None:
    """Return 1 for DAW, 2 for PLUGIN, or None if no 0x2D reply."""
    for role in ("sw_control", "plugin", "daw"):
        if role in in_ports and role in out_ports:
            mi = rtmidi.MidiIn()
            mo = rtmidi.MidiOut()
            mi.open_port(in_ports[role][0])
            mo.open_port(out_ports[role][0])
            mi.ignore_types(False, True, True)
            try:
                reply = _query_sysex_reply(
                    mi,
                    mo,
                    make_owner_query_sysex(dev_id),
                    lambda raw: len(raw) >= 9 and raw[4] == 0x2D,
                    timeout_s=0.4,
                )
                if reply:
                    return 2 if reply[7] == 0x01 else 1
            finally:
                mi.close_port()
                mo.close_port()
    return None


def run_oled_test(
    rtmidi,
    in_ports: dict[str, tuple[int, str]],
    out_ports: dict[str, tuple[int, str]],
    dev_id: int,
    use_daw: bool,
) -> dict[str, Any]:
    role = "daw" if use_daw else "plugin"
    owner_type = 0x02 if use_daw else 0x01
    target_slot = 1 if use_daw else 2
    if role not in out_ports:
        raise RuntimeError(f"Required OLED output port '{role}' not found")
    orig_slot = _query_active_slot(rtmidi, in_ports, out_ports, dev_id)
    mo = rtmidi.MidiOut()
    mo.open_port(out_ports[role][0])
    try:
        if orig_slot is not None and orig_slot != target_slot:
            mo.send_message(list(make_program_switch_sysex(target_slot, dev_id)))
            time.sleep(0.08)
        mo.send_message(list(make_screen_owner_sysex(owner_type, "MELODEE-PROBE-01", dev_id)))
        time.sleep(0.05)
        mo.send_message(list(make_line_format_sysex(0, 1, (0, 0, 0), (111, 168, 220), layout=3, dev_id=dev_id)))
        mo.send_message(list(make_line_text_sysex(0, "MELODEE PROBE", layout=3, dev_id=dev_id)))
        mo.send_message(list(make_line_format_sysex(1, 1, (255, 255, 255), (16, 20, 28), layout=2, dev_id=dev_id)))
        mo.send_message(list(make_line_text_sysex(1, f"OLED {role.upper()} OK", layout=2, dev_id=dev_id)))
        mo.send_message(list(make_line_format_sysex(2, 1, (255, 220, 40), (16, 20, 28), layout=2, dev_id=dev_id)))
        mo.send_message(list(make_line_text_sysex(2, "", layout=2, dev_id=dev_id)))
        time.sleep(0.06)
        tiles = make_blit_tiles_sysex(8, 72, 144, 4, (111, 168, 220), dev_id=dev_id)
        for pkt in tiles:
            mo.send_message(list(pkt))
            time.sleep(0.005)
        mo.send_message(list(make_heartbeat_sysex(owner_type, "MELODEE-PROBE-01", dev_id)))
        time.sleep(1.0)
        mo.send_message(list(make_screen_owner_sysex(0x00, "MELODEE-PROBE-01", dev_id)))
        if orig_slot is not None and orig_slot != target_slot:
            time.sleep(0.04)
            mo.send_message(list(make_program_switch_sysex(orig_slot, dev_id)))
        print(f"OLED test complete on {role} port (ownerType=0x{owner_type:02X}, {len(tiles)} blit tiles).")
        return {"port": role, "owner_type": owner_type, "blit_tiles": len(tiles), "ok": True}
    finally:
        mo.close_port()


def run_mode_switch_test(rtmidi, in_ports: dict[str, tuple[int, str]], out_ports: dict[str, tuple[int, str]], dev_id: int) -> dict[str, Any]:
    results: dict[str, Any] = {}
    orig_slot = _query_active_slot(rtmidi, in_ports, out_ports, dev_id)
    results["initial_slot"] = orig_slot
    if "plugin" in out_ports:
        mo = rtmidi.MidiOut()
        mo.open_port(out_ports["plugin"][0])
        try:
            for val in (0x01, 0x00):
                mo.send_message(list(make_mode_select_sysex(val, dev_id)))
                time.sleep(0.1)
            results["0x3A_sent"] = [0x01, 0x00]
        finally:
            mo.close_port()
    if "sw_control" in out_ports:
        mo = rtmidi.MidiOut()
        mo.open_port(out_ports["sw_control"][0])
        mi = None
        if "sw_control" in in_ports:
            mi = rtmidi.MidiIn()
            mi.open_port(in_ports["sw_control"][0])
            mi.ignore_types(False, True, True)
            _drain_in(mi)
        try:
            for slot_idx in (2, 1):
                mo.send_message(list(make_program_switch_sysex(slot_idx, dev_id)))
                time.sleep(0.15)
            if orig_slot is not None and orig_slot != 1:
                mo.send_message(list(make_program_switch_sysex(orig_slot, dev_id)))
                time.sleep(0.1)
            replies = []
            if mi is not None:
                while True:
                    m = mi.get_message()
                    if m is None:
                        break
                    replies.append(bytes(m[0]).hex(" "))
            results["0x62_sent"] = [2, 1]
            results["0x62_replies"] = replies
        finally:
            if mi is not None:
                mi.close_port()
            mo.close_port()
    print(f"Mode switch test complete (0x3A + 0x62): {results}")
    return results


def run_leds_test(rtmidi, out_ports: dict[str, tuple[int, str]]) -> dict[str, Any]:
    tested: dict[str, Any] = {}
    if "midi" in out_ports:
        mo = rtmidi.MidiOut()
        mo.open_port(out_ports["midi"][0])
        try:
            palette = [5, 9, 21, 41, 49, 25, 37, 61]
            for i, col in enumerate(palette):
                mo.send_message([0x96, 36 + i, col])
            time.sleep(0.6)
            for i in range(8):
                mo.send_message([0x96, 36 + i, 0])
            tested["pad_0x96"] = True
        finally:
            mo.close_port()
    for role in ("plugin", "daw"):
        if role not in out_ports:
            continue
        mo = rtmidi.MidiOut()
        mo.open_port(out_ports[role][0])
        try:
            for cc in (73, 74, 76, 77, 78, 82):
                mo.send_message([0x90, cc, 127])
            time.sleep(0.4)
            for cc in (73, 74, 76, 77, 78, 82):
                mo.send_message([0x90, cc, 0])
            tested[f"button_{role}"] = True
        finally:
            mo.close_port()
    print(f"LED test complete: {tested}")
    return tested


def run_interactive_controls(rtmidi, in_ports: dict[str, tuple[int, str]]) -> dict[str, Any]:
    opened: list[tuple[str, str, Any]] = []
    for role, (idx, name) in in_ports.items():
        mi = rtmidi.MidiIn()
        mi.open_port(idx)
        mi.ignore_types(False, True, True)
        _drain_in(mi)
        opened.append((role, name, mi))

    captured: dict[str, Any] = {}
    try:
        print("\nInteractive Control Verifier (listening across all MPK4 ports; press Enter to skip any prompt):")
        for key, prompt_text, expected_type in CONTROL_PROMPTS:
            for _, _, mi in opened:
                _drain_in(mi)
            print(f"\n-> {prompt_text} (waiting up to 10s)...")
            events: list[dict[str, Any]] = []
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                for role, name, mi in opened:
                    msg = mi.get_message()
                    if msg is not None:
                        decoded = decode_midi_message(msg[0], port_name=name, role=role)
                        if decoded["type"] == "sysex":
                            continue
                        events.append(decoded)
                        if len(events) >= 3 or (expected_type == "note_on" and decoded["type"] == "note_on"):
                            break
                if events and time.monotonic() + 9.2 < deadline and len(events) >= 2:
                    break
                time.sleep(0.01)
            if events:
                primary = events[0]
                captured[key] = {
                    "port": primary["port"],
                    "role": primary["role"],
                    "channel": primary["channel"],
                    "type": primary["type"],
                    "cc_or_note": primary["cc_or_note"],
                    "values": [v for e in events for v in e["values"]],
                    "events": events,
                }
                print(
                    f"   Recorded: role={primary['role']} ch={primary['channel']} "
                    f"type={primary['type']} id={primary['cc_or_note']} values={captured[key]['values']}"
                )
            else:
                print("   (no event captured)")
    finally:
        for _, _, mi in opened:
            mi.close_port()
    return captured


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Akai MPK Mini IV (MK4) hardware probe & protocol tester.")
    parser.add_argument("--list", action="store_true", help="List all MIDI IN/OUT ports and exit.")
    parser.add_argument("--non-interactive", action="store_true", help="Run Inquiry and Preset Slot 0..3 dumps only.")
    parser.add_argument("--test-oled", action="store_true", help="Test 0x1C/0x14/0x10/0x71/0x19 OLED protocol.")
    parser.add_argument("--oled-daw", action="store_true", help="With --test-oled, test ownerType=0x02 on DAW Port.")
    parser.add_argument("--test-mode-switch", action="store_true", help="Safely test 0x3A and 0x62 mode/preset switching.")
    parser.add_argument("--test-leds", action="store_true", help="Test Ch 7 (0x96) pad LEDs and button LEDs.")
    parser.add_argument("--out", type=Path, help="Write structured JSON probe report to this path.")
    parser.add_argument(
        "--patch-controller-json",
        nargs="?",
        const=Path(__file__).resolve().parents[1] / "controllers" / "akai-mpk-mini-4" / "controller.json",
        type=Path,
        help="Update CC numbers in controllers/akai-mpk-mini-4/controller.json from captured controls.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)
    if args.list:
        return print_port_listing()

    rtmidi, in_names, out_names = _open_rtmidi_ports()
    in_ports = discover_mpk4_ports(in_names)
    out_ports = discover_mpk4_ports(out_names)
    if not in_ports and not out_ports:
        print("No Akai MPK Mini IV ports detected. Run with --list to inspect available ports.", file=sys.stderr)
        return 1

    report: dict[str, Any] = {
        "ports": {
            "in": {r: name for r, (_, name) in in_ports.items()},
            "out": {r: name for r, (_, name) in out_ports.items()},
        },
    }
    report.update(run_inquiry_and_slots(rtmidi, in_ports, out_ports))
    dev_id = report["inquiry"]["device_id"] if report.get("inquiry") else 0x00

    if not args.non_interactive and not (args.test_oled or args.test_mode_switch or args.test_leds):
        report["controls"] = run_interactive_controls(rtmidi, in_ports)
    if args.test_oled:
        report["oled_test"] = run_oled_test(rtmidi, in_ports, out_ports, dev_id=dev_id, use_daw=args.oled_daw)
    if args.test_mode_switch:
        report["mode_switch_test"] = run_mode_switch_test(rtmidi, in_ports, out_ports, dev_id=dev_id)
    if args.test_leds:
        report["leds_test"] = run_leds_test(rtmidi, out_ports)

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote probe report to {args.out}")

    if args.patch_controller_json:
        _, changes = patch_controller_json(args.patch_controller_json, report)
        if changes:
            print(f"Patched {args.patch_controller_json}: " + "; ".join(changes))
        else:
            print(f"No CC changes needed in {args.patch_controller_json}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
