# Akai MPK Mini IV (MK4) Integration for Melodee OS (MPC Sample)

Zero-touch, upgrade-safe integration between the **Akai MPK Mini IV** and **Melodee OS** on the Akai MPC Sample (`keremimo/melodee-sample`), featuring:

- **Full 8-encoder & transport control** (relative 2's-complement endless encoders with zero parameter jumps, Push-Encoder wheel, `-`/`+`, `SHIFT`, `BANK A/B`, Play/Stop, Record, Overdub, Loop, Undo, Tap Tempo).
- **Dual-screen live feedback**:
  - **MPK Mini IV 160×80 color OLED**: automatic takeover (`0x1C` + `0x19` heartbeat), track-tinted Home View showing all 8 active knob names, and flicker-free `0x71` pixel-blitted turn HUD with live value bar.
  - **Melodee 320×240 LCD**: `[K#] PARAM  VALUE` header chip overlay (`draw_controller_knob_header`) whenever any controller encoder turns.
- **Pad RGB LED feedback** (`0x96` Ch 7) mirroring active, populated, and muted pads.
- **Eliminates Cable 2 double-triggers** (`consume_ports` filters mirrored notes/CCs from `Plugin Port` before `MidiIo::receive()`).
- **Upgrade-safe SD-card plugin layout**: `Melodee/Controllers/akai-mpk-mini-4/` survives `sd-update.sh` OS upgrades untouched.

---

## One-Click Web Installer (GitHub Pages)

The fastest way to install Melodee OS (with the QuickJS controller host) + the Akai MPK Mini IV driver onto your MPC Sample SD card — with zero terminal commands or manual building:

**Open [https://bxshi.github.io/melodee-mpk-mini-4/](https://bxshi.github.io/melodee-mpk-mini-4/)** in **Chrome, Edge, or Brave** (uses the browser File System Access API):

1. On your MPC Sample, enable **Settings → SYSTEM → USB → SD Card Access** (or insert the SD card into your computer).
2. Click **Select SD Card Root** and choose the top-level SD card folder (e.g. `MPC_Sample`, not `Melodee/`).
3. Review the options (ARM64 `sample-base` binary, `akai-mpk-mini-4` controller driver, `Melodee/settings` auto-merge, optional `usb_host_boot=1`) and click **Install & Verify**.
4. The installer automatically backs up your original `autorun/melodee/` files to `autorun/melodee.orig/` (once, for one-click rollback), updates `SHA256SUMS`, and **re-reads and cryptographically verifies all 5/5 SHA-256 hashes** on the SD card before telling you it is safe to eject.

---

## Quickstart (CLI / Local Setup)

### 1. Prepare Your Melodee SD Card (Automated)

Insert your MPC Sample SD card and run:

```bash
python3 tools/mpk4_melodee_setup.py --sd /Volumes/YOUR_SD --usb-host-boot --export-syx
```

What this does automatically:
1. Installs [controllers/akai-mpk-mini-4/](file:///Users/dash/Projects/melodee-mpk-mini-4/controllers/akai-mpk-mini-4/controller.json) to `<SD>/Melodee/Controllers/akai-mpk-mini-4/`.
2. Backs up `<SD>/Melodee/settings` to `settings.bak` and merges `midi_port=1`, `midi_in_channel=0`, `pad_midi_in=1`, and `usb_host_boot=1` (preserving all existing keys and order).
3. Exports a verified 284-byte `0x64` preset (`mpk4-melodee.syx`) to `<SD>/Melodee/SysEx/`.

> [!TIP]
> Running on stock/unpatched Melodee right now? Add `--tier0-fallback` to also configure `remote_*_cc` transport/preset mappings in `Melodee/settings`, and optionally `--push-ram` (with `uv run`) to push the 284-byte preset directly to a connected MPK Mini IV. Use `--dry-run` to preview changes first.

### 2. Hardware Setup on MPC Sample

- Connect the Akai MPK Mini IV to the MPC Sample via a **powered USB hub** (the MPC Sample USB-C port does not supply VBUS power).
- With `usb_host_boot=1` (or `Settings → SYSTEM → USB host = On`), Melodee detects the MPK Mini IV automatically on plug-in, switches it to DAW mode (`0x62 01`) or tracks Plugin mode (`0x2D`), claims the OLED, syncs BPM (`0x6C`), and lights the pads (`0x96`).

---

## Architecture Overview (Option B: Upgrade-Safe Controller Plugins)

Melodee OS's `sd-update.sh` only replaces `CARD/autorun/melodee/` and `autorun.*`; everything inside `CARD/Melodee/` persists across OS updates. Rather than hardcoding MPK Mini IV logic inside Melodee's core, [patches/0001-controller-plugins-quickjs.patch](file:///Users/dash/Projects/melodee-mpk-mini-4/patches/0001-controller-plugins-quickjs.patch) adds a lightweight **QuickJS Controller Host** (`src/melodee/controllers/`) that reuses the QuickJS runtime already linked into Melodee:

1. **Discovery**: Scans `<SD>/Melodee/Controllers/*/controller.json` (`api_version: 1`).
2. **Port Claiming & Cable 2 Fix**: Matches ALSA ports by role (`midi`, `daw`, `plugin`, `sw_control`) and drops inbound MIDI from `consume_ports` before `MidiIo::receive()`, stopping the MPK Mini IV's `Plugin Port` note/CC mirror from double-triggering Melodee.
3. **RT-Safe Threading**: The real-time MIDI thread only enqueues packets into a bounded queue; the UI/service loop runs QuickJS (`driver.js`), emits shell actions (`knob_turn`, `knob_set`, `wheel`, `press`, `shift`), sends `<= 256`-byte SysEx/LED packets, and pushes UI state diffs (`onState`).
4. **Drop-In Drivers**: Controller logic lives entirely in `Melodee/Controllers/akai-mpk-mini-4/{controller.json,driver.js}` — editable without recompiling C++.

---

## Control Map

| MPK Mini IV Control | Port / Channel | Action in Melodee OS | With `SHIFT` Held |
| :--- | :--- | :--- | :--- |
| **25-Key Keybed + Pitch/Mod/Sustain** | `MIDI Port` Ch 1 | Plays active track (zero-latency via `MidiIo`) | — |
| **8 Pads (Bank A / B)** | `MIDI Port` Ch 10 (`36..51`) | Triggers pads / kits (RGB LEDs via `0x96` Ch 7) | — |
| **8 Endless Encoders (`K1..K8`)** | `DAW` (Rel) / `Plugin` (Abs) `CC 24..31` | Page layer: `K1..K3`, `Shift K1..K3`, Fader, Track Vol (`mixer` layer via `BANK A/B`) | Fine adjustment |
| **Push-Encoder (Turn)** | `DAW Port` `CC 14` / `CC 72` | Main Wheel (`+`/`-` scroll) | Shift + Wheel |
| **Push-Encoder (Click)** | `DAW Port` `CC 13` | Wheel Push (Confirm / Select) | Back |
| **`-` / `+`** | `DAW Port` `CC 80` / `CC 81` | Melodee `-` / `+` | Undo / Redo |
| **`SHIFT`** | `DAW Port` `CC 17` | Melodee `SHIFT` overlay + OLED Shift legend | — |
| **`BANK A/B`** | `DAW Port` `CC 12` | Toggle Knobs: `PAGE` ↔ `MIXER` | Bank Next |
| **`PLAY/STOP`** | `DAW Port` `CC 76` | Play / Stop (double-tap Stop = MIDI Panic) | Continue (`play_continue`) |
| **`RECORD`** | `DAW Port` `CC 77` | Seq Record / Arm | Quantize (`quantize`) |
| **`OVERDUB`** | `DAW Port` `CC 78` | Sample Record / Overdub | Rec Quantize toggle (`rec_quantize`) |
| **`LOOP`** | `DAW Port` `CC 74` | Loop toggle | — |
| **`UNDO`** | `DAW Port` `CC 73` | Undo | Redo |
| **`TAP TEMPO`** | `DAW Port` `CC 82` | Tap Tempo | — |

---

## Hardware Probe (`tools/mpk4_probe.py`)

Uses a PEP 723 header (`python-rtmidi`) so `uv run` works with zero manual venv setup on macOS and Linux:

```bash
# List all MIDI IN/OUT ports and highlight matched MPK Mini IV roles
uv run tools/mpk4_probe.py --list

# Non-interactive Universal Device Inquiry + Preset Slots 0..3 dump
uv run tools/mpk4_probe.py --non-interactive --out probe_report.json

# Interactive probe across all MPK4 ports + auto-update controller.json CCs
uv run tools/mpk4_probe.py --out probe_report.json --patch-controller-json

# Safe OLED, mode switch (0x3A / 0x62), and LED checks
uv run tools/mpk4_probe.py --test-oled --oled-daw
uv run tools/mpk4_probe.py --test-mode-switch
uv run tools/mpk4_probe.py --test-leds
```

See [docs/PROTOCOL.md](file:///Users/dash/Projects/melodee-mpk-mini-4/docs/PROTOCOL.md) for the full byte-level specification.

---

## Upstream PR & Local Testing Guide

### Run Python Tool Tests

```bash
python3 -m unittest discover -s tests -v
```

### Build & Test the Melodee C++17 QuickJS Host Patch

```bash
git clone --recursive https://github.com/keremimo/melodee-sample.git /tmp/melodee-sample
cd /tmp/melodee-sample
git checkout 3914525b5b3587eb549872248510c6f1ef267ec0
git apply /path/to/melodee-mpk-mini-4/patches/0001-controller-plugins-quickjs.patch

# Fetch QuickJS 2025-04-26 and run end-to-end QuickJS + driver.js tests
python3 -c 'import importlib.util, pathlib; r=pathlib.Path("."); s=importlib.util.spec_from_file_location("d", r/"src/melodee/dependencies.py"); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.prepare_quickjs(r)'
MELODEE_MPK4_CONTROLLERS_DIR=/path/to/melodee-mpk-mini-4/controllers python3 -m unittest tests/test_controllers.py -v
```

### Submitting Upstream to `keremimo/melodee-sample`

1. Fork `keremimo/melodee-sample` and create branch `feat/controller-plugins` off `main`.
2. Apply [patches/0001-controller-plugins-quickjs.patch](patches/0001-controller-plugins-quickjs.patch) — note that `base/` and `core/` submodules remain untouched so the PR stays cleanly scoped to `src/melodee/`, `Makefile`, `docs/CONTROLLERS.md`, and `tests/`.
3. Verify CI passes (both `test-tools-and-host` and ARM64 `build-arm64` via [.github/workflows/build-and-test.yml](.github/workflows/build-and-test.yml)).
4. Open the PR proposing `Melodee/Controllers/` as Melodee's universal upgrade-safe external controller plugin standard, referencing `controllers/akai-mpk-mini-4/` as a reference driver.

---

## Credits

Melodee OS is the work of **Kerem Kiliç (Ellic Studio)** ([keremimo/melodee-sample](https://github.com/keremimo/melodee-sample)). The controller plugin patch follows Melodee's AGPL-3.0-only licensing and architecture.
