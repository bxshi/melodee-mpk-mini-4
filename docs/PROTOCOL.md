# Akai MPK Mini IV (MK4) USB-MIDI & SysEx Protocol Reference

Verified against physical Akai MPK Mini IV hardware (`VID 0x09E8`, `PID 0x005D`, firmware `v1.41`–`v1.43`, SysEx Manufacturer `0x47`, Model `0x5D`, Family `0x0019`) and `mk4-synth` (`MpkMiniMk4Display.h` / `MpkMiniMk4Display.cpp`).

---

## 1. USB-MIDI Port Topology

When connected over USB-C, the Akai MPK Mini IV exposes **4 IN** and **5 OUT** virtual MIDI cables:

| Cable | macOS CoreMIDI Name | Linux ALSA Subdevice Role | Direction | Primary Purpose |
| :---: | :--- | :--- | :---: | :--- |
| **0** | `MPK mini IV MIDI Port` | `midi` | IN / OUT | Keybed (Ch 1), Pads (Ch 10), Pitch/Mod/Sustain, Knobs `CC 24..31` (Plugin/User), Pad LED feedback (`0x96` Ch 7 OUT). |
| **1** | `MPK mini IV DAW Port` | `daw` | IN / OUT | Transport & nav CCs (Ch 1), relative `CC 24..31` in `Slot 1 (DAW)`, DAW OLED ownership (`0x1C ownerType=0x02`). |
| **2** | `MPK mini IV Plugin Port` | `plugin` | IN / OUT | Plugin OLED takeover (`0x1C ownerType=0x01`), `0x3A` mode/bank select, `0x12` knob seeding, `0x6C` tempo, `0x71` pixel blit, `0x19` heartbeat. **Note:** mirrors keybed notes & `CC 24..31`, so Melodee's `consume_ports` filters Cable 2 from `MidiIo` to prevent double-triggers. |
| **3** | `MPK mini IV Software Control Port` | `sw_control` | IN / OUT | 284-byte preset RAM/Flash read (`0x66` -> `0x67`) and write (`0x64`), `0x1C ownerType=0x03`. |
| **4** | `MPK mini IV Din Port` | `din` | OUT only | Hardware 5-pin DIN MIDI Out passthrough. |

---

## 2. Universal Device Inquiry (`06 01` -> `06 02`)

- **Request**: `F0 7E 7F 06 01 F7`
  - **Important (`FW v1.43`)**: Send on **`Software Control Port`** (`sw_control`); `Plugin Port` returns 0 replies to `06 01`.
- **Reply** (35 bytes):
  `F0 7E <devId> 06 02 47 5D 00 19 <fw0> <fw1> <fw2> <fw3> <sysexId> <hw0..hw3> <serial16> F7`
  - Bytes `5..6`: `0x47` (Akai), `0x5D` (MPK Mini IV)
  - Bytes `7..8`: `0x00 0x19` (Family `0x0019`)
  - Bytes `9..12`: Firmware digits `v(fw0*10+fw1).(fw2*10+fw3)` (e.g. `00 01 04 03` -> `v1.43`)
  - Bytes `18..33`: 16-byte ASCII serial number

---

## 3. Control & CC Map

### Keybed, Wheels & Pads (`MIDI Port`, Cable 0)

| Control | Channel | Message | Range / Notes |
| :--- | :---: | :--- | :--- |
| **25-Key Keybed** | Ch 1 (`0x90`/`0x80`) | Note On / Off | `48..72` (`C3..C5`) at default Octave 0 |
| **Pitch Bend** | Ch 1 (`0xE0`) | 14-bit Pitch Bend | `0..16383`, center `8192` |
| **Mod Wheel** | Ch 1 (`0xB0`) | `CC 1` | `0..127` |
| **Sustain Pedal** | Ch 1 (`0xB0`) | `CC 64` | `0` released / `127` pressed |
| **8 Pads (Bank A / B)** | Ch 10 (`0x99`/`0x89`) | Notes `36..43` / `44..51` | Also configurable to PC (`32..47`) or CC (`0..15`) |

### 8 Endless Encoders (`K1..K8`)

- **CC Numbers**: `CC 24..31` (`0x18..0x1F`)
- **`Slot 1 (DAW)` (`mode = 1`, Relative 2's-complement)**:
  - Clockwise: `1..15` (`+1..+15`)
  - Counter-clockwise: `127..113` (`-1..-15`)
- **`Slot 2 (PLUGIN)` / `Slot 3..8 (USER)` (`mode = 0`, Absolute)**:
  - Continuous `0..127` (pre-seeded via `0x12` to prevent parameter jumps)

### Transport, Navigation & Modifiers (`DAW Port`, Cable 1, Ch 1 `0xB0`)

| Control | Default CC | Encoding / Values |
| :--- | :---: | :--- |
| **Push-Encoder Turn** | `CC 14` (alt `CC 72`) | Relative 2's-complement (`1..63` = +n, `127..65` = -n; `CC 14` verified on `FW v1.43` `DAW Port`) |
| **Push-Encoder Click** | `CC 13` | Momentary: `127` press / `0` release |
| **`-` / `+`** | `CC 80` / `CC 81` | Momentary: `127` press / `0` release |
| **`SHIFT`** | `CC 17` | Momentary: `127` held / `0` released (also firmware fine-adjust) |
| **`BANK A/B`** | `CC 12` | Momentary: `127` press / `0` release |
| **`UNDO`** | `CC 73` | **Pulse-only**: `127` on press (no `0` release event sent) |
| **`LOOP`** | `CC 74` | **Pulse-only**: `127` on press (no `0` release event sent) |
| **`PLAY/STOP`** | `CC 76` | **Pulse-only**: `127` on press (no `0` release event sent) |
| **`RECORD`** | `CC 77` | **Pulse-only**: `127` on press (no `0` release event sent) |
| **`OVERDUB`** | `CC 78` | Treated as pulse-only (`127` press) when present |
| **`TAP TEMPO`** | `CC 82` | Momentary: `127` press / `0` release |

> [!NOTE]
> **Live `FW v1.43` Interactive Probe Notes (`probe_report.json`):**
> - In `DAW` mode, pads (`36..51`, Ch 10) mirror identically on **both** `MIDI Port` and `DAW Port` (and in `PLUGIN` mode on `Plugin Port`), confirming why `consume_ports` must filter `daw`, `plugin`, and `sw_control` before `MidiIo::receive()`.
> - Pulse-only transport buttons (`CC 73`, `74`, `76`, `77`) emit only `127` with no `0` release message, so `driver.js` emits an immediate press+release pulse for those controls.

---

## 4. Live 160×80 OLED Protocol (`Plugin Port` / `DAW Port`)

All SysEx commands use the Akai header: `F0 47 <devId> 5D <cmd> <lenHi> <lenLo> ... F7`.

### Ownership (`0x1C`), Query (`0x2D`) & Heartbeat (`0x19`)

- **OLED Ownership Follows Active Hardware Slot (`FW v1.43` Verified)**:
  - When `Slot 1 (DAW)` is active: claim OLED on **`DAW Port`** with `ownerType = 0x02` (`Plugin Port` `0x01` is rejected with `19 00 01 00`).
  - When `Slot 2 (PLUGIN)` is active: claim OLED on **`Plugin Port`** with `ownerType = 0x01`.
- **Take / Release Ownership (`0x1C`)**:
  `F0 47 <dev> 5D 1C 00 11 <ownerType> <16-byte ASCII UUID> F7` (25 bytes)
  - `ownerType`: `0x00` Release, `0x01` Plugin (`Plugin Port`), `0x02` DAW (`DAW Port`), `0x03` Software Control (`Software Control Port`).
- **Query Active Mode / Owner (`0x2D`)**:
  - Request: `F0 47 <dev> 5D 2D 00 00 F7`
  - Reply: `F0 47 <dev> 5D 2D 00 01 00 F7` (`DAW` active) or `2D 00 01 01` (`PLUGIN` active).
- **Heartbeat (`0x19`)**:
  - Device ping (every ~2.0 s): `F0 47 <dev> 5D 19 00 00 F7`
  - Host keepalive pong (send within 6.0 s, e.g. every 1.5 s):
    `F0 47 <dev> 5D 19 00 11 <ownerType> <16-byte ASCII UUID> F7`
  - Built-in device menu preemption: device sends `F0 47 <dev> 5D 19 00 01 00 F7` when user opens an internal menu, and `19 00 11 ...` when closed (host must redraw all lines).

### Formatted Text Lines (`0x14` & `0x10`)

- **Line Format (`0x14`)** (17 bytes):
  `F0 47 <dev> 5D 14 00 09 <layout> <line> <align> <fgR5> <fgG6> <fgB5> <bgR5> <bgG6> <bgB5> F7`
  - `layout`: `0` = 5 lines × 16 px, `1` = 5 lines inverted, `2` = 3 lines × 24 px, `3` = 3 lines header
  - `align`: `0` = Left, `1` = Center, `2` = Right
  - Colors are unmasked 5-6-5 components (`R`: `0..31`, `G`: `0..63`, `B`: `0..31`).
- **Line Text (`0x10`)**:
  `F0 47 <dev> 5D 10 <lenHi> <lenLo> <layout> <line> <up to 31 ASCII chars> 00 F7`

### Raw RGB565 Pixel Blit (`0x71`)

- **Blit (`0x71`)** (accepted on any cable; 160×80 framebuffer):
  `F0 47 <dev> 5D 71 <lenHi> <lenLo> <xHi> <xLo> <yHi> <yLo> <wHi> <wLo> <hHi> <hLo> (<R5> <G6> <B5>)*w*h F7`
  - Framing overhead is 16 bytes. To fit within Melodee's 256-byte `MidiPacket` limit, tile blits to `<= 80` pixels per packet (e.g. `16×4` = 64 pixels = **208 bytes**).
  - Wait one render tick (~40–60 ms) after `0x1C` or `0x14` before blitting so hardware line clears do not overwrite blitted pixels.

---

## 5. Knob Seeding (`0x12`), Tempo (`0x6C`), Slot Switch (`0x62`) & Mode Select (`0x3A`)

- **Remote Slot Switch (`0x62`)** (verified `FW v1.43` — switches Active RAM without touching hardware buttons):
  `F0 47 <dev> 5D 62 00 01 <slot 1..2> F7` (9 bytes, **1-indexed**: `0x01` = `Slot 1 (DAW)`, `0x02` = `Slot 2 (PLUGIN)`; `0x00` is ignored)
- **Pre-seed Knob Accumulator (`0x12`)** (`Plugin Port`):
  `F0 47 <dev> 5D 12 00 02 <knob 0..7> <value 0..127> F7` (10 bytes)
- **Sync Hardware Tempo (`0x6C`)** (`Plugin Port`, clamped `30..240` BPM):
  `F0 47 <dev> 5D 6C 00 02 <bpm >> 7> <bpm & 0x7F> F7` (10 bytes)
- **Mode / Bank Select (`0x3A`)** (`Plugin Port` only; silently dropped on `DAW Port`):
  `F0 47 <dev> 5D 3A 00 01 <val> F7` (9 bytes; toggles Bank A/B state/LED in Plugin mode: `0x01` = Bank A White LED, `0x00` = Bank B Red LED; does not switch `DAW` <-> `PLUGIN` slots)
- **Keybed Octave / Transpose (`0x3B` / `0x6A`)**:
  - `OCT-`/`OCT+` emits `F0 47 <dev> 5D 3B 00 01 <oct 0..8> F7` (center `4`).
  - Query via `F0 47 <dev> 5D 6A 00 02 <idxHi> <idxLo> F7` (`idx=0x02` octave `0..8`, `idx=0x03` transpose `0..24`, center `12`).
- **OLED Framebuffer Readback (`0x72`)**:
  - `F0 47 <dev> 5D 72 00 00 F7` returns `0x71` RGB565 pixel chunks for verification.

---

## 6. 284-Byte Preset Layout (`0x66` / `0x67` / `0x64`, `Software Control Port`)

- **Query Slot (`0x66`)**:
  `F0 47 7F 5D 66 00 00 <slot> F7` (`slot`: `0x00` Active RAM, `0x01` DAW, `0x02` PLUGIN, `0x03..0x08` USER1..USER6)
- **Reply (`0x67`) / Write (`0x64`)** (284 bytes):
  - `0..7`: `F0 47 7F 5D <67|64> 02 14 <slot>`
  - `8..23`: 16-byte null-padded ASCII preset name
  - `24`: Keybed MIDI channel (`0` = Ch 1)
  - `25`: Pad MIDI channel (`9` = Ch 10)
  - `26`: Keybed octave offset
  - `27`: Preset tempo (`120` default)
  - `28..36`: Global arp / clock / transpose header bytes
  - `37..116`: 16 Pad descriptors (`16 × 5` bytes at `37 + p*5`: `[note, pc, cc, mode, color]`)
  - `117..276`: 8 Knob descriptors (`8 × 20` bytes at `117 + k*20`: `[cc, min, max, mode, 16-byte ASCII label]`)
  - `277..282`: 6-byte trailer
  - `283`: `0xF7`

> [!CAUTION]
> **Safety Rules:**
> - **NEVER** send command `0x74` (enters firmware update bootloader) or `F0 00 20 6E ...` (inMusic factory test/erase).
> - **NEVER** flash `0x64` to `slot = 1` (`DAW`) or `slot = 2` (`PLUGIN`). Use `slot = 0` (volatile Active RAM) or `slot = 3..8` (`USER1..USER6`).

---

## 7. Pad RGB LED Feedback (`0x96`)

Send **Note-On on Channel 7 (`0x96`)** to `MPK mini IV MIDI Port` (Cable 0 OUT):
- `note`: `36..51` (Pads 1..16 across Bank A/B)
- `velocity`: Akai palette index (`0` Off, `4` Light Red, `5` Red, `9` Amber, `21` Green, `22` Dim Green, `25` Emerald, `33` Cyan, `41` Blue, `49` Purple, `61` Yellow)
