"use strict";

/**
 * Akai MPK Mini IV (MK4) Controller Plugin for Melodee OS (api_version: 1, QuickJS ES2020)
 *
 * Implements the hardware-verified Akai MPK Mini IV protocol (FW v1.41–v1.43):
 *  - Universal Device Inquiry (F0 7E 7F 06 01 F7 on sw_control) -> devId & firmware version
 *  - Slot 2 (PLUGIN) auto-select (0x62 00 01 02) + Plugin Port OLED takeover (0x1C ownerType=0x01),
 *    which suppresses the MK4's built-in knob popup so turning knobs never leaves ghost pixels!
 *  - Dynamic 0x2D slot-change listener (seamlessly follows PLUGIN <-> DAW slot switches)
 *  - Proactive + reactive 0x19 heartbeat, menu preemption handling (19 00 01 00 / 19 00 11),
 *    and 500ms probeScreen() recovery while nativeUiOpen
 *  - Clean 3-line 24px Home View (0x03/0x02) + blank 8px bottom strip (y=72..79)
 *  - Ghost-free, flicker-free Knob Turn HUD: 3-line header/label/empty-row + deferred (>=60ms)
 *    0x71 RGB565 2x value text (y=48..71) + 4px fill/bipolar bar (y=73..76), tiled in 16x4
 *    (208-byte) packets to stay strictly <= 256 bytes
 *  - 8 endless encoders (CC 24..31): absolute on Plugin port with 0x12 pre-seeding + echo
 *    suppression, plus relative 2's-comp on DAW port
 *  - Full transport (pulse-only 127 buttons), navigation, push-encoder, Shift, Bank A/B
 *  - Pad RGB LED feedback (Ch 7 Note-On 0x96, notes 36..51) & Tempo Sync (0x6C)
 */
(function () {
  const AKAI_MFG = 0x47;
  const MPK4_MODEL = 0x5d;
  const OWNER_UUID = "MELODEE-MPK4-001"; // Exactly 16 ASCII bytes
  const MAX_PACKET_BYTES = 256;

  // 3-line 24px layout constants for 0x14 / 0x10 (y = 0..23, 24..47, 48..71; y = 72..79 is host strip)
  const LAYOUT_THREE_NORMAL = 0x02;
  const LAYOUT_THREE_HEADER = 0x03;
  const ALIGN_CENTER = 0x01;

  // 0x71 host framebuffer geometry: bottom 32px (y = 48..79), 160x32
  // Tiled in 16x4 blocks: 16 header/footer + 64 * 3 = 208 bytes (<= 256)
  // Rows ty = 0..5 cover Line 2 value area (y = 48..71); rows ty = 6..7 cover bottom strip (y = 72..79)
  const OLED_W = 160;
  const HUD_Y = 48;
  const HUD_H = 32;
  const TILE_W = 16;
  const TILE_H = 4;
  const TILES_X = OLED_W / TILE_W; // 10
  const TILES_Y = HUD_H / TILE_H; // 8
  const STRIP_TILE_Y0 = 6; // y = 48 + 6*4 = 72..79

  const ECHO_SUPPRESS_MS = 150;
  const DOUBLE_TAP_STOP_MS = 300;
  const HUD_BLIT_MIN_MS = 50; // ~20 Hz max blit rate
  const DEFER_BLIT_MS = 60;   // Wait >=60ms after 0x1C claim or Line 2 rewrite before 0x71 blits
  const PROBE_SCREEN_MS = 500;
  const TICK_MS = 50;

  // ---------------------------------------------------------------------------
  // Configuration with safe defaults
  // ---------------------------------------------------------------------------
  const rawCfg = (host && host.config && typeof host.config === "object") ? host.config : {};
  const cfg = {
    oledEnabled: rawCfg.oledEnabled !== false,
    oledOwnerType: typeof rawCfg.oledOwnerType === "number" ? (rawCfg.oledOwnerType & 0x7f) : 1,
    oledPort: typeof rawCfg.oledPort === "string" ? rawCfg.oledPort : "plugin",
    autoSelectSlot: (typeof rawCfg.autoSelectSlot === "number")
      ? rawCfg.autoSelectSlot
      : ((rawCfg.autoSelectSlot === false || rawCfg.autoSelectPluginSlot === false) ? 0 : (rawCfg.autoSelectDawSlot === true ? 1 : 2)),
    oledHudMs: typeof rawCfg.oledHudMs === "number" ? Math.max(250, rawCfg.oledHudMs) : 1500,
    heartbeatMs: typeof rawCfg.heartbeatMs === "number" ? Math.max(500, rawCfg.heartbeatMs) : 1500,
    padLedsEnabled: rawCfg.padLedsEnabled !== false,
    tempoSyncEnabled: rawCfg.tempoSyncEnabled !== false,
    seedKnobsOnPageChange: rawCfg.seedKnobsOnPageChange !== false,
    pushEncoderCcs: Array.isArray(rawCfg.pushEncoderCcs) ? rawCfg.pushEncoderCcs : [14, 72],
    pushClickCc: typeof rawCfg.pushClickCc === "number" ? rawCfg.pushClickCc : 13,
    minusCc: typeof rawCfg.minusCc === "number" ? rawCfg.minusCc : 80,
    plusCc: typeof rawCfg.plusCc === "number" ? rawCfg.plusCc : 81,
    shiftCc: typeof rawCfg.shiftCc === "number" ? rawCfg.shiftCc : 17,
    bankAbCc: typeof rawCfg.bankAbCc === "number" ? rawCfg.bankAbCc : 12,
    undoCc: typeof rawCfg.undoCc === "number" ? rawCfg.undoCc : 73,
    loopCc: typeof rawCfg.loopCc === "number" ? rawCfg.loopCc : 74,
    playCc: typeof rawCfg.playCc === "number" ? rawCfg.playCc : 76,
    recordCc: typeof rawCfg.recordCc === "number" ? rawCfg.recordCc : 77,
    overdubCc: typeof rawCfg.overdubCc === "number" ? rawCfg.overdubCc : 78,
    overdubAction: typeof rawCfg.overdubAction === "string" ? rawCfg.overdubAction : "sample_record",
    overdubShiftAction: typeof rawCfg.overdubShiftAction === "string" ? rawCfg.overdubShiftAction : "rec_quantize",
    tapTempoCc: typeof rawCfg.tapTempoCc === "number" ? rawCfg.tapTempoCc : 82,
    knobBaseCc: typeof rawCfg.knobBaseCc === "number" ? rawCfg.knobBaseCc : 24
  };

  // ---------------------------------------------------------------------------
  // Compact 5x7 Bitmap Font (5 columns, 7 rows; bit 0 = top row, bit 6 = bottom row)
  // ---------------------------------------------------------------------------
  const FONT_5X7 = {
    " ": [0x00, 0x00, 0x00, 0x00, 0x00],
    "!": [0x00, 0x00, 0x5f, 0x00, 0x00],
    "#": [0x14, 0x7f, 0x14, 0x7f, 0x14],
    "%": [0x23, 0x13, 0x08, 0x64, 0x62],
    "(": [0x00, 0x1c, 0x22, 0x41, 0x00],
    ")": [0x00, 0x41, 0x22, 0x1c, 0x00],
    "*": [0x14, 0x08, 0x3e, 0x08, 0x14],
    "+": [0x08, 0x08, 0x3e, 0x08, 0x08],
    ",": [0x00, 0x50, 0x30, 0x00, 0x00],
    "-": [0x08, 0x08, 0x08, 0x08, 0x08],
    ".": [0x00, 0x60, 0x60, 0x00, 0x00],
    "/": [0x20, 0x10, 0x08, 0x04, 0x02],
    "0": [0x3e, 0x51, 0x49, 0x45, 0x3e],
    "1": [0x00, 0x42, 0x7f, 0x40, 0x00],
    "2": [0x42, 0x61, 0x51, 0x49, 0x46],
    "3": [0x21, 0x41, 0x45, 0x4b, 0x31],
    "4": [0x18, 0x14, 0x12, 0x7f, 0x10],
    "5": [0x27, 0x45, 0x45, 0x45, 0x39],
    "6": [0x3c, 0x4a, 0x49, 0x49, 0x30],
    "7": [0x01, 0x71, 0x09, 0x05, 0x03],
    "8": [0x36, 0x49, 0x49, 0x49, 0x36],
    "9": [0x06, 0x49, 0x49, 0x29, 0x1e],
    ":": [0x00, 0x36, 0x36, 0x00, 0x00],
    "<": [0x08, 0x14, 0x22, 0x41, 0x00],
    "=": [0x14, 0x14, 0x14, 0x14, 0x14],
    ">": [0x00, 0x41, 0x22, 0x14, 0x08],
    "?": [0x02, 0x01, 0x51, 0x09, 0x06],
    "A": [0x7e, 0x11, 0x11, 0x11, 0x7e],
    "B": [0x7f, 0x49, 0x49, 0x49, 0x36],
    "C": [0x3e, 0x41, 0x41, 0x41, 0x22],
    "D": [0x7f, 0x41, 0x41, 0x22, 0x1c],
    "E": [0x7f, 0x49, 0x49, 0x49, 0x41],
    "F": [0x7f, 0x09, 0x09, 0x09, 0x01],
    "G": [0x3e, 0x41, 0x49, 0x49, 0x7a],
    "H": [0x7f, 0x08, 0x08, 0x08, 0x7f],
    "I": [0x00, 0x41, 0x7f, 0x41, 0x00],
    "J": [0x20, 0x40, 0x41, 0x3f, 0x01],
    "K": [0x7f, 0x08, 0x14, 0x22, 0x41],
    "L": [0x7f, 0x40, 0x40, 0x40, 0x40],
    "M": [0x7f, 0x02, 0x0c, 0x02, 0x7f],
    "N": [0x7f, 0x04, 0x08, 0x10, 0x7f],
    "O": [0x3e, 0x41, 0x41, 0x41, 0x3e],
    "P": [0x7f, 0x09, 0x09, 0x09, 0x06],
    "Q": [0x3e, 0x41, 0x51, 0x21, 0x5e],
    "R": [0x7f, 0x09, 0x19, 0x29, 0x46],
    "S": [0x46, 0x49, 0x49, 0x49, 0x31],
    "T": [0x01, 0x01, 0x7f, 0x01, 0x01],
    "U": [0x3f, 0x40, 0x40, 0x40, 0x3f],
    "V": [0x1f, 0x20, 0x40, 0x20, 0x1f],
    "W": [0x3f, 0x40, 0x38, 0x40, 0x3f],
    "X": [0x63, 0x14, 0x08, 0x14, 0x63],
    "Y": [0x07, 0x08, 0x70, 0x08, 0x07],
    "Z": [0x61, 0x51, 0x49, 0x45, 0x43],
    "[": [0x00, 0x7f, 0x41, 0x41, 0x00],
    "]": [0x00, 0x41, 0x41, 0x7f, 0x00],
    "_": [0x40, 0x40, 0x40, 0x40, 0x40],
    "|": [0x00, 0x00, 0x7f, 0x00, 0x00],
    "~": [0x04, 0x02, 0x04, 0x08, 0x04]
  };

  // ---------------------------------------------------------------------------
  // Akai Pad RGB Palette (closest-color LUT for Ch 7 Note-On velocity 0..127)
  // ---------------------------------------------------------------------------
  const AKAI_PALETTE = [
    { vel: 5,  r: 255, g: 32,  b: 32  }, // Red
    { vel: 9,  r: 255, g: 128, b: 0   }, // Amber / Orange
    { vel: 13, r: 255, g: 224, b: 0   }, // Yellow
    { vel: 21, r: 32,  g: 224, b: 64  }, // Green
    { vel: 29, r: 0,   g: 210, b: 180 }, // Teal / Mint
    { vel: 37, r: 0,   g: 192, b: 255 }, // Cyan
    { vel: 41, r: 48,  g: 112, b: 255 }, // Blue
    { vel: 45, r: 96,  g: 64,  b: 255 }, // Indigo
    { vel: 49, r: 176, g: 64,  b: 255 }, // Purple
    { vel: 53, r: 255, g: 64,  b: 192 }, // Magenta / Pink
    { vel: 57, r: 255, g: 48,  b: 112 }, // Rose
    { vel: 3,  r: 240, g: 240, b: 240 }  // White
  ];

  // ---------------------------------------------------------------------------
  // Runtime State
  // ---------------------------------------------------------------------------
  let connected = false;
  let availablePorts = {};
  let devId = 0x00;
  let currentOledPort = cfg.oledPort; // Dynamically follows "plugin" <-> "daw" on 0x2D
  let ownershipLocked = false;
  let nativeUiOpen = false;
  let probing = false;
  let lastProbeMs = 0;
  let tickTimerId = null;
  let lastHeartbeatMs = 0;

  let shiftHeld = false;
  let knobLayer = "page"; // "page" | "mixer"
  let lastState = null;

  // Knob tracking & echo suppression
  const lastKnobDawMs = new Array(8).fill(-10000);
  const lastKnobSeedMs = new Array(8).fill(-10000);
  const lastSeededVals = new Array(8).fill(-1);
  let lastSeedContextKey = "";

  // Button press state tracking (for momentary 127/0 controls)
  const pressedControlByCc = Object.create(null);
  let lastStopSentMs = -10000;
  let assumedStoppedUntilMs = -10000;

  // OLED diff cache & deferred 0x71 host layer state
  let oledMode = "none"; // "none" | "home" | "hud"
  const cachedLines = [null, null, null];
  let hudKnobIndex = -1;
  let hudUntilMs = 0;
  let lastHudBlitMs = -10000;
  let deferredHostDraw = false;
  let deferredReadyMs = 0;
  let hudDirty = false;
  let stripValid = false;
  let stripBg565 = -1;
  const hudFb = new Uint16Array(OLED_W * HUD_H);
  const hudSentFb = new Uint16Array(OLED_W * HUD_H);
  let hudSentValid = false;

  // Pad LEDs & Tempo diff caches
  const lastPadVel = new Array(16).fill(-1);
  let lastSentBpm = -1;

  // ---------------------------------------------------------------------------
  // Color & String Utilities
  // ---------------------------------------------------------------------------
  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function parseColor(c, fallback) {
    if (c && typeof c === "object" && typeof c.r === "number") {
      return {
        r: clamp(c.r | 0, 0, 255),
        g: clamp(c.g | 0, 0, 255),
        b: clamp(c.b | 0, 0, 255)
      };
    }
    if (typeof c === "number" && isFinite(c)) {
      const n = c >>> 0;
      return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
    }
    if (typeof c === "string") {
      const m = c.trim().replace(/^#/, "");
      if (m.length === 6) {
        const n = parseInt(m, 16);
        if (!isNaN(n)) {
          return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
        }
      }
    }
    return fallback || { r: 61, g: 139, b: 255 };
  }

  function mixColor(a, b, t) {
    return {
      r: clamp(Math.round(a.r + (b.r - a.r) * t), 0, 255),
      g: clamp(Math.round(a.g + (b.g - a.g) * t), 0, 255),
      b: clamp(Math.round(a.b + (b.b - a.b) * t), 0, 255)
    };
  }

  function colorLuma(c) {
    return (c.r * 299 + c.g * 587 + c.b * 114) / 1000;
  }

  function toR5(r) { return (r >> 3) & 0x1f; }
  function toG6(g) { return (g >> 2) & 0x3f; }
  function toB5(b) { return (b >> 3) & 0x1f; }

  function toRgb565(c) {
    return (toR5(c.r) << 11) | (toG6(c.g) << 5) | toB5(c.b);
  }

  function colorToAkaiVel(c, dim) {
    let bestVel = 41;
    let bestDist = 1e9;
    for (let i = 0; i < AKAI_PALETTE.length; i++) {
      const p = AKAI_PALETTE[i];
      const dr = c.r - p.r;
      const dg = c.g - p.g;
      const db = c.b - p.b;
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDist) {
        bestDist = d;
        bestVel = p.vel;
      }
    }
    if (dim) {
      // Avoid colliding dim white (3 + 1 = 4) with muted red (4)
      if (bestVel === 3) return 1;
      return clamp(bestVel + 1, 1, 127);
    }
    return bestVel;
  }

  function sanitizeAscii(str, maxLen) {
    const s = String(str == null ? "" : str);
    let out = "";
    const limit = maxLen || 31;
    for (let i = 0; i < s.length && out.length < limit; i++) {
      const code = s.charCodeAt(i);
      if (code >= 32 && code <= 126) {
        out += s[i];
      } else if (code === 0x00b7 || code === 0x2022) {
        out += "|";
      } else if (code === 0x25b6) {
        out += ">";
      } else if (code === 0x25cf) {
        out += "*";
      } else {
        out += " ";
      }
    }
    return out;
  }

  function asciiBytes16(str) {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      out[i] = i < str.length ? (str.charCodeAt(i) & 0x7f) : 0x20;
    }
    return out;
  }

  function decodeRel2s(val) {
    if (val >= 1 && val <= 63) return val;
    if (val >= 65 && val <= 127) return val - 128;
    return 0;
  }

  // Layout 3 bold face fits ~11 chars across 160px; longer text falls back to Layout 2 to avoid marquee clipping
  function headerLayoutFor(text) {
    return text.length > 11 ? LAYOUT_THREE_NORMAL : LAYOUT_THREE_HEADER;
  }

  // ---------------------------------------------------------------------------
  // MIDI / SysEx Transport Helpers
  // ---------------------------------------------------------------------------
  function activeOledPort() {
    if (availablePorts[currentOledPort]) return currentOledPort;
    if (availablePorts[cfg.oledPort]) return cfg.oledPort;
    if (availablePorts.plugin) return "plugin";
    if (availablePorts.daw) return "daw";
    return currentOledPort;
  }

  function activeOwnerType() {
    const port = activeOledPort();
    if (port === "plugin") return 0x01;
    if (port === "daw") return 0x02;
    if (port === "sw_control") return 0x03;
    return cfg.oledOwnerType || 0x01;
  }

  function switchActiveOledSlot(targetPort) {
    if (targetPort !== "daw" && targetPort !== "plugin") return;
    if (!availablePorts[targetPort] || currentOledPort === targetPort) return;
    currentOledPort = targetPort;
    ownershipLocked = false;
    nativeUiOpen = false;
    probing = false;
    invalidateOled();
    host.log("mpk4: hardware slot switched -> oledPort=" + currentOledPort + " (ownerType=" + activeOwnerType() + ")");
    if (cfg.oledEnabled) {
      claimOled();
      renderOled(true);
    }
    if (currentOledPort === "plugin" && lastState) {
      seedHardwareKnobs(lastState, true);
    }
  }

  function sendPacket(role, bytes) {
    if (!connected || !bytes || bytes.length === 0) return false;
    if (bytes.length > MAX_PACKET_BYTES) {
      host.log("mpk4: dropped oversized MIDI packet (" + bytes.length + " > " + MAX_PACKET_BYTES + ")");
      return false;
    }
    const u8 = (bytes instanceof Uint8Array) ? bytes : new Uint8Array(bytes);
    host.sendMidi(role, u8);
    return true;
  }

  function sendOled(bytes) {
    return sendPacket(activeOledPort(), bytes);
  }

  // ---------------------------------------------------------------------------
  // MPK Mini IV SysEx Packet Builders
  // ---------------------------------------------------------------------------
  function makeDeviceInquiry() {
    return new Uint8Array([0xf0, 0x7e, 0x7f, 0x06, 0x01, 0xf7]);
  }

  function makeSelectSlotSysEx(slot1Indexed) {
    return new Uint8Array([
      0xf0, AKAI_MFG, devId, MPK4_MODEL, 0x62, 0x00, 0x01,
      slot1Indexed & 0x7f,
      0xf7
    ]);
  }

  function makeOwnerSysEx(cmd, ownerType) {
    const uuid = asciiBytes16(OWNER_UUID);
    const out = new Uint8Array(25);
    out[0] = 0xf0;
    out[1] = AKAI_MFG;
    out[2] = devId;
    out[3] = MPK4_MODEL;
    out[4] = cmd; // 0x1C claim/release, 0x19 heartbeat reply
    out[5] = 0x00;
    out[6] = 0x11;
    out[7] = ownerType & 0x7f;
    for (let i = 0; i < 16; i++) out[8 + i] = uuid[i];
    out[24] = 0xf7;
    return out;
  }

  function makeLineFormatSysEx(line, align, fg, bg, layout) {
    return new Uint8Array([
      0xf0, AKAI_MFG, devId, MPK4_MODEL, 0x14, 0x00, 0x09,
      layout & 0x03,
      line & 0x07,
      align & 0x03,
      toR5(fg.r), toG6(fg.g), toB5(fg.b),
      toR5(bg.r), toG6(bg.g), toB5(bg.b),
      0xf7
    ]);
  }

  function makeLineTextSysEx(line, text, layout) {
    const clean = sanitizeAscii(text, 31);
    const payloadLen = 2 + clean.length + 1;
    const out = new Uint8Array(7 + payloadLen + 1);
    out[0] = 0xf0;
    out[1] = AKAI_MFG;
    out[2] = devId;
    out[3] = MPK4_MODEL;
    out[4] = 0x10;
    out[5] = (payloadLen >> 7) & 0x7f;
    out[6] = payloadLen & 0x7f;
    out[7] = layout & 0x03;
    out[8] = line & 0x07;
    for (let i = 0; i < clean.length; i++) {
      out[9 + i] = clean.charCodeAt(i) & 0x7f;
    }
    out[9 + clean.length] = 0x00;
    out[9 + clean.length + 1] = 0xf7;
    return out;
  }

  function makeKnobValueSysEx(knobIndex, value7Bit) {
    return new Uint8Array([
      0xf0, AKAI_MFG, devId, MPK4_MODEL, 0x12, 0x00, 0x02,
      clamp(knobIndex | 0, 0, 7),
      clamp(value7Bit | 0, 0, 127),
      0xf7
    ]);
  }

  function makeTempoSysEx(bpm) {
    const clamped = clamp(Math.round(bpm), 30, 240);
    return new Uint8Array([
      0xf0, AKAI_MFG, devId, MPK4_MODEL, 0x6c, 0x00, 0x02,
      (clamped >> 7) & 0x7f,
      clamped & 0x7f,
      0xf7
    ]);
  }

  function makeBankSelectSysEx(isBankB) {
    return new Uint8Array([
      0xf0, AKAI_MFG, devId, MPK4_MODEL, 0x3a, 0x00, 0x01,
      isBankB ? 0x00 : 0x01,
      0xf7
    ]);
  }

  // Builds a 0x71 raw RGB565 pixel blit for a 16x4 tile (208 bytes total <= 256)
  function makeTileBlitSysEx(tx, ty) {
    const x = tx * TILE_W;
    const y = HUD_Y + ty * TILE_H;
    const count = TILE_W * TILE_H; // 64
    const payload = 8 + count * 3; // 200
    const out = new Uint8Array(7 + payload + 1); // 208
    let o = 0;
    out[o++] = 0xf0;
    out[o++] = AKAI_MFG;
    out[o++] = devId;
    out[o++] = MPK4_MODEL;
    out[o++] = 0x71;
    out[o++] = (payload >> 7) & 0x7f;
    out[o++] = payload & 0x7f;
    out[o++] = (x >> 7) & 0x7f;
    out[o++] = x & 0x7f;
    out[o++] = (y >> 7) & 0x7f;
    out[o++] = y & 0x7f;
    out[o++] = (TILE_W >> 7) & 0x7f;
    out[o++] = TILE_W & 0x7f;
    out[o++] = (TILE_H >> 7) & 0x7f;
    out[o++] = TILE_H & 0x7f;

    const fbY0 = ty * TILE_H;
    for (let j = 0; j < TILE_H; j++) {
      const rowOff = (fbY0 + j) * OLED_W + x;
      for (let i = 0; i < TILE_W; i++) {
        const px = hudFb[rowOff + i];
        out[o++] = (px >> 11) & 0x1f;
        out[o++] = (px >> 5) & 0x3f;
        out[o++] = px & 0x1f;
      }
    }
    out[o] = 0xf7;
    return out;
  }

  // ---------------------------------------------------------------------------
  // OLED Ownership, Diff-Cached 3-Line Writer & Deferred 0x71 Host Renderer
  // ---------------------------------------------------------------------------
  function invalidateOled() {
    oledMode = "none";
    for (let i = 0; i < 3; i++) cachedLines[i] = null;
    deferredHostDraw = false;
    deferredReadyMs = 0;
    hudDirty = false;
    stripValid = false;
    stripBg565 = -1;
    hudSentValid = false;
  }

  function claimOled() {
    if (!cfg.oledEnabled || !connected || nativeUiOpen) return false;
    if (!ownershipLocked) {
      sendOled(makeOwnerSysEx(0x1c, activeOwnerType()));
      ownershipLocked = true;
      lastHeartbeatMs = host.nowMs();
      invalidateOled();
    }
    return true;
  }

  function releaseOled() {
    if (!ownershipLocked) return;
    sendOled(makeOwnerSysEx(0x1c, 0x00));
    ownershipLocked = false;
    invalidateOled();
  }

  function probeScreen() {
    if (!cfg.oledEnabled || !connected) return;
    probing = true;
    lastProbeMs = host.nowMs();
    sendOled(makeOwnerSysEx(0x1c, activeOwnerType()));
  }

  function sendKeepalive() {
    if (!cfg.oledEnabled || !connected || nativeUiOpen) return;
    sendOled(makeOwnerSysEx(0x19, activeOwnerType()));
    lastHeartbeatMs = host.nowMs();
  }

  function writeLineIfChanged(line, text, align, fg, bg, layout, force) {
    const clean = sanitizeAscii(text, 31);
    const fg565 = toRgb565(fg);
    const bg565 = toRgb565(bg);
    const prev = cachedLines[line];
    if (!force && prev &&
        prev.text === clean &&
        prev.align === align &&
        prev.fg565 === fg565 &&
        prev.bg565 === bg565 &&
        prev.layout === layout) {
      return false;
    }
    sendOled(makeLineFormatSysEx(line, align, fg, bg, layout));
    sendOled(makeLineTextSysEx(line, clean, layout));
    cachedLines[line] = { text: clean, align: align, fg565: fg565, bg565: bg565, layout: layout };
    return true;
  }

  function buildTheme(st) {
    const accent = parseColor(st && st.trackColor, { r: 61, g: 139, b: 255 });
    const recColor = { r: 224, g: 24, b: 56 };
    const black = { r: 0, g: 0, b: 0 };
    const white = { r: 255, g: 255, b: 255 };

    const headerBg = (st && st.recording) ? recColor : accent;
    const headerFg = colorLuma(headerBg) > 140 ? black : white;
    const bodyBg = mixColor(black, accent, 0.07);
    const labelFg = mixColor(white, accent, 0.12);
    const mutedFg = mixColor({ r: 150, g: 156, b: 168 }, accent, 0.25);
    const valueFg = mixColor(accent, white, 0.40);
    const barTrack = mixColor(bodyBg, accent, 0.20);

    return { accent, recColor, headerBg, headerFg, bodyBg, labelFg, mutedFg, valueFg, barTrack };
  }

  function blitTileRows(tyStart, tyEnd, forceAll) {
    for (let ty = tyStart; ty < tyEnd; ty++) {
      for (let tx = 0; tx < TILES_X; tx++) {
        let dirty = forceAll || !hudSentValid;
        if (!dirty) {
          const x = tx * TILE_W;
          const fbY0 = ty * TILE_H;
          for (let j = 0; j < TILE_H && !dirty; j++) {
            const rowOff = (fbY0 + j) * OLED_W + x;
            for (let i = 0; i < TILE_W; i++) {
              if (hudFb[rowOff + i] !== hudSentFb[rowOff + i]) {
                dirty = true;
                break;
              }
            }
          }
        }
        if (dirty) {
          sendOled(makeTileBlitSysEx(tx, ty));
          const x = tx * TILE_W;
          const fbY0 = ty * TILE_H;
          for (let j = 0; j < TILE_H; j++) {
            const rowOff = (fbY0 + j) * OLED_W + x;
            for (let i = 0; i < TILE_W; i++) {
              hudSentFb[rowOff + i] = hudFb[rowOff + i];
            }
          }
        }
      }
    }
  }

  function paintBottomStrip(bg565, force) {
    const startOff = STRIP_TILE_Y0 * TILE_H * OLED_W;
    hudFb.fill(bg565, startOff, OLED_W * HUD_H);
    blitTileRows(STRIP_TILE_Y0, TILES_Y, force || !stripValid);
    stripBg565 = bg565;
    stripValid = true;
  }

  // Clean 3-line 24px Home View + blank 8px bottom strip (y = 72..79)
  function renderHomeView(st, force, justClaimed) {
    const theme = buildTheme(st);
    const trackNum = (st && typeof st.trackIndex === "number") ? (st.trackIndex + 1) : 1;
    const trackName = sanitizeAscii((st && st.trackName) || "TRACK", 11).toUpperCase();
    const bpmStr = (st && typeof st.bpm === "number") ? String(Math.round(st.bpm)) : "120";

    // Line 0: Track banner (bold Layout 3 if <= 11 chars)
    const line0 = "T" + trackNum + " " + trackName;

    // Line 1: Layer + Page/Stage (concise)
    const layerTag = (knobLayer === "mixer") ? "MIXER" : "PAGE";
    const pageTag = sanitizeAscii((st && (st.pageName || st.stageName)) || "MAIN", 9).toUpperCase();
    const line1 = shiftHeld ? (layerTag + " | SHF") : (layerTag + " | " + pageTag);

    // Line 2: Transport + BPM
    let line2;
    if (shiftHeld) {
      line2 = "FINE | QNTZ";
    } else if (st && st.recording) {
      line2 = "* REC  " + bpmStr;
    } else if (st && st.playing) {
      line2 = "> PLAY " + bpmStr;
    } else {
      line2 = "STOP   " + bpmStr;
    }

    const fresh = force || oledMode === "none";
    const fromHud = oledMode === "hud";
    writeLineIfChanged(0, line0, ALIGN_CENTER, theme.headerFg, theme.headerBg, headerLayoutFor(line0), fresh);
    writeLineIfChanged(1, line1, ALIGN_CENTER, theme.mutedFg, theme.bodyBg, LAYOUT_THREE_NORMAL, fresh);
    const line2Written = writeLineIfChanged(2, line2, ALIGN_CENTER, (st && st.recording) ? theme.recColor : theme.accent, theme.bodyBg, LAYOUT_THREE_NORMAL, fresh || fromHud);

    oledMode = "home";
    hudSentValid = false;

    const bg565 = toRgb565(theme.bodyBg);
    const now = host.nowMs();
    if (justClaimed || fromHud || line2Written) {
      // Defer bottom-strip 0x71 paint >=60ms until MK4 finishes applying 0x1C / Line 2 repaint
      deferredHostDraw = true;
      deferredReadyMs = now + DEFER_BLIT_MS;
      stripValid = false;
      return;
    }

    if (!stripValid || stripBg565 !== bg565) {
      if (deferredHostDraw && now < deferredReadyMs) return;
      paintBottomStrip(bg565, !stripValid);
      deferredHostDraw = false;
    }
  }

  // Draws 2x scaled 5x7 ASCII text into hudFb (160x32)
  function drawHudText2x(text, yTop, fg565) {
    const upper = sanitizeAscii(text, 13).toUpperCase();
    const step = 12; // 10px glyph + 2px spacing
    const totalW = upper.length > 0 ? (upper.length * step - 2) : 0;
    let x0 = Math.floor((OLED_W - totalW) / 2);

    for (let c = 0; c < upper.length; c++) {
      const glyph = FONT_5X7[upper[c]] || FONT_5X7[" "];
      for (let col = 0; col < 5; col++) {
        const bits = glyph[col];
        for (let row = 0; row < 7; row++) {
          if ((bits >> row) & 1) {
            const px = x0 + col * 2;
            const py = yTop + row * 2;
            for (let dy = 0; dy < 2; dy++) {
              const yy = py + dy;
              if (yy < 0 || yy >= HUD_H) continue;
              const rowOff = yy * OLED_W;
              for (let dx = 0; dx < 2; dx++) {
                const xx = px + dx;
                if (xx >= 0 && xx < OLED_W) {
                  hudFb[rowOff + xx] = fg565;
                }
              }
            }
          }
        }
      }
      x0 += step;
    }
  }

  function fillHudRect(x, y, w, h, color565) {
    const x0 = clamp(x | 0, 0, OLED_W);
    const x1 = clamp((x + w) | 0, 0, OLED_W);
    const y0 = clamp(y | 0, 0, HUD_H);
    const y1 = clamp((y + h) | 0, 0, HUD_H);
    for (let yy = y0; yy < y1; yy++) {
      const rowOff = yy * OLED_W;
      for (let xx = x0; xx < x1; xx++) {
        hudFb[rowOff + xx] = color565;
      }
    }
  }

  function resolveHudKnob(st, knobIdx) {
    if (knobLayer === "mixer" && st && Array.isArray(st.mixerLevels) &&
        knobIdx >= 0 && knobIdx < st.mixerLevels.length &&
        typeof st.mixerLevels[knobIdx] === "number" && isFinite(st.mixerLevels[knobIdx])) {
      const bankBase = Math.floor(((typeof st.trackIndex === "number" ? st.trackIndex : 0) / 8)) * 8;
      const val7 = clamp(Math.round(st.mixerLevels[knobIdx]), 0, 127);
      return {
        index: knobIdx,
        label: "T" + (bankBase + knobIdx + 1) + " VOL",
        value: Math.round((val7 / 127) * 100) + "%",
        fill: val7 / 127,
        bipolar: false
      };
    }
    const knobs = (st && Array.isArray(st.knobs)) ? st.knobs : [];
    return knobs[knobIdx] || { index: knobIdx, label: "KNOB " + (knobIdx + 1), value: "", fill: 0, bipolar: false };
  }

  function flushKnobHudPixels(st, knobIdx, forceAll) {
    const theme = buildTheme(st);
    const k = resolveHudKnob(st, knobIdx);

    const bg565 = toRgb565(theme.bodyBg);
    const fg565 = toRgb565(theme.valueFg);
    const accent565 = toRgb565(theme.accent);
    const track565 = toRgb565(theme.barTrack);
    const cap565 = toRgb565({ r: 255, g: 255, b: 255 });

    hudFb.fill(bg565);

    // Big 2x value text centered in Line 2 region (y = 0..23 -> screen y = 48..71)
    const valStr = (k.value != null && String(k.value).length > 0)
      ? String(k.value)
      : (Math.round(clamp(typeof k.fill === "number" ? k.fill : 0, 0, 1) * 100) + "%");
    drawHudText2x(valStr, 5, fg565);

    // Crisp 4px horizontal progress/bipolar bar in bottom strip (y = 25..28 -> screen y = 73..76)
    const barX = 8;
    const barW = 144;
    const barY = 25;
    const barH = 4;
    fillHudRect(barX, barY, barW, barH, track565);

    let norm = (typeof k.fill === "number" && isFinite(k.fill)) ? k.fill : 0;
    if (k.bipolar && norm < 0) {
      norm = (norm + 1) * 0.5;
    }
    norm = clamp(norm, 0, 1);

    if (k.bipolar) {
      const mid = barX + (barW >> 1);
      const pos = barX + Math.round(norm * barW);
      if (pos >= mid) {
        fillHudRect(mid, barY, Math.max(1, pos - mid), barH, accent565);
      } else {
        fillHudRect(pos, barY, Math.max(1, mid - pos), barH, accent565);
      }
      fillHudRect(mid - 1, barY - 1, 2, barH + 2, cap565);
      fillHudRect(clamp(pos - 1, barX, barX + barW - 2), barY, 2, barH, cap565);
    } else {
      const fillW = Math.round(norm * barW);
      if (fillW > 0) {
        fillHudRect(barX, barY, fillW, barH, accent565);
        fillHudRect(clamp(barX + fillW - 2, barX, barX + barW - 2), barY, 2, barH, cap565);
      }
    }

    blitTileRows(0, TILES_Y, forceAll);
    hudSentValid = true;
    stripValid = true;
    stripBg565 = bg565;
    lastHudBlitMs = host.nowMs();
    deferredHostDraw = false;
    hudDirty = false;
  }

  // Ghost-free 3-line Knob Turn HUD (matching MpkMiniMk4Display::showKnobHud)
  function renderKnobHud(st, knobIdx, force, justClaimed) {
    const theme = buildTheme(st);
    const k = resolveHudKnob(st, knobIdx);

    const trackNum = (st && typeof st.trackIndex === "number") ? (st.trackIndex + 1) : 1;
    const suffix = (knobLayer === "mixer") ? " MIX" : (shiftHeld ? " FINE" : "");
    const line0 = "T" + trackNum + "  K" + (knobIdx + 1) + suffix;
    const line1 = sanitizeAscii(k.label || ("KNOB " + (knobIdx + 1)), 16).toUpperCase();

    const entering = force || oledMode !== "hud";
    writeLineIfChanged(0, line0, ALIGN_CENTER, theme.accent, theme.bodyBg, headerLayoutFor(line0), entering);
    writeLineIfChanged(1, line1, ALIGN_CENTER, theme.labelFg, theme.bodyBg, LAYOUT_THREE_NORMAL, entering);
    // Line 2 stays empty: MK4 clears y=48..71 to bodyBg once, host draws 2x value on top via 0x71
    const line2Reset = writeLineIfChanged(2, "", ALIGN_CENTER, theme.valueFg, theme.bodyBg, LAYOUT_THREE_NORMAL, entering);
    oledMode = "hud";

    const now = host.nowMs();
    if (justClaimed || line2Reset) {
      // Defer 0x71 pixel blits >=60ms so the MK4's async claim/Line 2 repaint never wipes them
      deferredHostDraw = true;
      deferredReadyMs = now + DEFER_BLIT_MS;
      hudDirty = true;
      hudSentValid = false;
      lastHudBlitMs = now;
      return;
    }

    if (deferredHostDraw && now < deferredReadyMs) {
      hudDirty = true;
      return;
    }

    if ((now - lastHudBlitMs) < HUD_BLIT_MIN_MS && !deferredHostDraw) {
      hudDirty = true;
      return;
    }

    flushKnobHudPixels(st, knobIdx, deferredHostDraw);
  }

  function renderOled(force) {
    if (!cfg.oledEnabled || !connected || nativeUiOpen) return;
    const wasLocked = ownershipLocked;
    if (!claimOled()) return;
    const justClaimed = !wasLocked;

    const now = host.nowMs();
    const st = lastState;

    // Check if host state itself reports a recently touched knob
    if (st && typeof st.touchedKnob === "number" && st.touchedKnob >= 0 && st.touchedKnob < 8) {
      if (typeof st.touchedAgeMs === "number" && st.touchedAgeMs < cfg.oledHudMs) {
        hudKnobIndex = st.touchedKnob;
        const candidateUntil = now + (cfg.oledHudMs - st.touchedAgeMs);
        if (candidateUntil > hudUntilMs) hudUntilMs = candidateUntil;
      }
    }

    if (hudKnobIndex >= 0 && now < hudUntilMs) {
      renderKnobHud(st, hudKnobIndex, force, justClaimed);
    } else {
      hudKnobIndex = -1;
      hudDirty = false;
      renderHomeView(st, force, justClaimed);
    }
  }

  // ---------------------------------------------------------------------------
  // Knob Pre-Seeding (0x12), Pad RGB LEDs (0x96), Tempo Sync (0x6C)
  // ---------------------------------------------------------------------------
  function seedHardwareKnobs(st, force) {
    if (!cfg.seedKnobsOnPageChange || !connected || !st) return;
    const now = host.nowMs();
    const isMixer = knobLayer === "mixer";
    const bankBase = Math.floor(((typeof st.trackIndex === "number" ? st.trackIndex : 0) / 8)) * 8;
    const ctxKey = isMixer
      ? ("mixer|" + bankBase)
      : (String(st.trackIndex) + "|" + String(st.pageName || "") + "|page");
    const contextChanged = force || (ctxKey !== lastSeedContextKey);
    if (!contextChanged) return;

    if (isMixer) {
      // Only seed mixer layer from state.mixerLevels (never from unrelated page cards!)
      if (!Array.isArray(st.mixerLevels)) return;
      lastSeedContextKey = ctxKey;
      for (let k = 0; k < 8 && k < st.mixerLevels.length; k++) {
        if ((now - lastKnobDawMs[k]) < ECHO_SUPPRESS_MS) continue;
        const raw = st.mixerLevels[k];
        if (typeof raw !== "number" || !isFinite(raw)) continue;
        const val7 = clamp(Math.round(raw), 0, 127);
        if (force || val7 !== lastSeededVals[k]) {
          sendOled(makeKnobValueSysEx(k, val7));
          lastSeededVals[k] = val7;
          lastKnobSeedMs[k] = now;
        }
      }
      return;
    }

    if (!Array.isArray(st.knobs)) return;
    lastSeedContextKey = ctxKey;
    for (let k = 0; k < 8; k++) {
      if ((now - lastKnobDawMs[k]) < ECHO_SUPPRESS_MS) continue;
      const item = st.knobs[k];
      if (!item || typeof item.fill !== "number" || !isFinite(item.fill)) continue;
      let norm = item.fill;
      if (item.bipolar && norm < 0) norm = (norm + 1) * 0.5;
      const val7 = clamp(Math.round(clamp(norm, 0, 1) * 127), 0, 127);
      if (force || val7 !== lastSeededVals[k]) {
        sendOled(makeKnobValueSysEx(k, val7));
        lastSeededVals[k] = val7;
        lastKnobSeedMs[k] = now;
      }
    }
  }

  function updatePadLeds(st, force) {
    if (!cfg.padLedsEnabled || !connected || !st || !Array.isArray(st.pads)) return;
    for (let i = 0; i < st.pads.length && i < 16; i++) {
      const p = st.pads[i];
      if (!p) continue;
      const idx = (typeof p.index === "number" && p.index >= 0 && p.index < 16) ? p.index : i;
      let vel = 0;
      if (p.muted) {
        vel = 4; // Dim red for muted
      } else if (p.active) {
        vel = p.color != null ? colorToAkaiVel(parseColor(p.color), false) : 3;
      } else if (p.populated) {
        vel = p.color != null ? colorToAkaiVel(parseColor(p.color), true) : 42;
      } else {
        vel = 0;
      }
      if (force || vel !== lastPadVel[idx]) {
        sendPacket("midi", [0x96, 36 + idx, vel & 0x7f]);
        lastPadVel[idx] = vel;
      }
    }
  }

  function updateTempoSync(st) {
    if (!cfg.tempoSyncEnabled || !connected || !st || typeof st.bpm !== "number" || !isFinite(st.bpm)) return;
    const bpm = clamp(Math.round(st.bpm), 30, 240);
    if (bpm !== lastSentBpm) {
      sendOled(makeTempoSysEx(bpm));
      lastSentBpm = bpm;
    }
  }

  // ---------------------------------------------------------------------------
  // Incoming SysEx Handling (Identity Reply + 0x2D Slot + 0x19 Heartbeat/Menu)
  // ---------------------------------------------------------------------------
  function handleSysEx(bytes) {
    const len = bytes.length;
    if (len < 6 || bytes[0] !== 0xf0 || bytes[len - 1] !== 0xf7) return;

    // Universal Device Inquiry Reply: F0 7E <devId> 06 02 47 5D ... F7
    if (len >= 15 && bytes[1] === 0x7e && bytes[3] === 0x06 && bytes[4] === 0x02) {
      if (bytes[5] === AKAI_MFG && bytes[6] === MPK4_MODEL) {
        const replyDev = bytes[2] & 0x7f;
        const parsedDevId = (replyDev === 0x7f) ? (bytes[13] & 0x7f) : replyDev;
        const devIdChanged = parsedDevId !== devId;
        devId = parsedDevId;
        const fwMaj = bytes[9] * 10 + bytes[10];
        const fwMin = bytes[11] * 10 + bytes[12];
        const minStr = fwMin < 10 ? ("0" + fwMin) : String(fwMin);
        host.log("mpk4: identified MPK mini IV devId=0x" + devId.toString(16) + " fw=v" + fwMaj + "." + minStr);
        if (devIdChanged) {
          // Re-send slot select & OLED claim using the newly learned devId
          if (cfg.autoSelectSlot === 1 || cfg.autoSelectSlot === 2) {
            sendOled(makeSelectSlotSysEx(cfg.autoSelectSlot));
          }
          if (cfg.oledEnabled) {
            ownershipLocked = false;
            nativeUiOpen = false;
            invalidateOled();
            claimOled();
            if (lastState) renderOled(true);
          }
          lastSentBpm = -1;
          lastSeedContextKey = "";
          if (lastState) {
            seedHardwareKnobs(lastState, true);
            updateTempoSync(lastState);
          }
        }
      }
      return;
    }

    // Akai MPK Mini IV SysEx: F0 47 <dev> 5D <cmd> ... F7
    if (len < 8 || bytes[1] !== AKAI_MFG || bytes[3] !== MPK4_MODEL) return;
    const cmd = bytes[4];

    if (cmd === 0x2d && len === 9 && bytes[5] === 0x00 && bytes[6] === 0x01) {
      // Active hardware slot notification: 2D 00 01 00 = DAW slot, 2D 00 01 01 = PLUGIN slot
      if (bytes[7] === 0x00) {
        switchActiveOledSlot("daw");
      } else if (bytes[7] === 0x01) {
        switchActiveOledSlot("plugin");
      }
      return;
    }

    if (cmd === 0x19) {
      // Heartbeat ping: F0 47 <dev> 5D 19 00 00 F7
      if (len === 8 && bytes[5] === 0x00 && bytes[6] === 0x00) {
        nativeUiOpen = false;
        probing = false;
        sendKeepalive();
        return;
      }
      // Native menu preemption: F0 47 <dev> 5D 19 00 01 00 F7
      if (len === 9 && bytes[5] === 0x00 && bytes[6] === 0x01 && bytes[7] === 0x00) {
        if (ownershipLocked || probing) {
          nativeUiOpen = true;
          ownershipLocked = false;
          probing = false;
          lastProbeMs = host.nowMs();
          invalidateOled();
        }
        return;
      }
      // Ownership ack / native menu closed: F0 47 <dev> 5D 19 00 11 <type> <uuid16> F7
      if (len >= 10 && bytes[5] === 0x00 && bytes[6] === 0x11) {
        if (nativeUiOpen) {
          nativeUiOpen = false;
          ownershipLocked = true;
          probing = false;
          invalidateOled();
          renderOled(true);
        }
        probing = false;
        return;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Incoming MIDI CC Handling (DAW Port & Plugin Port)
  // ---------------------------------------------------------------------------
  function triggerPress(cc, down, controlWhenDown) {
    if (down) {
      pressedControlByCc[cc] = controlWhenDown;
      host.action("press", { control: controlWhenDown, down: true });
    } else {
      const ctrl = pressedControlByCc[cc] || controlWhenDown;
      delete pressedControlByCc[cc];
      host.action("press", { control: ctrl, down: false });
    }
  }

  // Hardware-verified on FW v1.43: transport/undo/loop buttons emit pulse-only 127 (no 0 release).
  function pulsePress(control, down) {
    if (!down) return;
    host.action("press", { control: control, down: true });
    host.action("press", { control: control, down: false });
  }

  function handleDawCc(cc, val) {
    const now = host.nowMs();
    const down = val >= 64;

    // 8 Endless Encoders (CC 24..31): relative 2's-complement (when in DAW slot)
    // Note: MPK4 firmware already divides delta by 4 when SHIFT is held, so pass fine:false to avoid double-scaling
    if (cc >= cfg.knobBaseCc && cc < cfg.knobBaseCc + 8) {
      const index = cc - cfg.knobBaseCc;
      const delta = decodeRel2s(val);
      if (delta !== 0) {
        lastKnobDawMs[index] = now;
        host.action("knob_turn", { index: index, delta: delta, fine: false, layer: knobLayer });
        hudKnobIndex = index;
        hudUntilMs = now + cfg.oledHudMs;
        renderOled(false);
      }
      return;
    }

    // Push-encoder rotation (CC 14 or CC 72)
    if (cfg.pushEncoderCcs.indexOf(cc) !== -1) {
      const delta = decodeRel2s(val);
      if (delta !== 0) {
        host.action("wheel", { delta: delta, shift: shiftHeld });
      }
      return;
    }

    // Push-encoder click (CC 13)
    if (cc === cfg.pushClickCc) {
      triggerPress(cc, down, shiftHeld ? "back" : "wheel_push");
      return;
    }

    // SHIFT modifier (CC 17)
    if (cc === cfg.shiftCc) {
      if (shiftHeld !== down) {
        shiftHeld = down;
        host.action("shift", { held: shiftHeld });
        renderOled(false);
      }
      return;
    }

    // BANK A/B (CC 12): toggles encoder layer "page" <-> "mixer" (Shift -> bank_next + resync LED on release)
    if (cc === cfg.bankAbCc) {
      if (shiftHeld || (!down && pressedControlByCc[cc] === "bank_next")) {
        triggerPress(cc, down, "bank_next");
        if (!down && availablePorts.plugin) {
          sendPacket("plugin", makeBankSelectSysEx(knobLayer === "mixer"));
        }
      } else if (down) {
        knobLayer = (knobLayer === "page") ? "mixer" : "page";
        host.notice(knobLayer === "mixer" ? "KNOBS: MIXER" : "KNOBS: PAGE");
        if (availablePorts.plugin) {
          sendPacket("plugin", makeBankSelectSysEx(knobLayer === "mixer"));
        }
        renderOled(true);
        seedHardwareKnobs(lastState, true);
      }
      return;
    }

    // '-' button (CC 80): minus (Shift -> undo)
    if (cc === cfg.minusCc) {
      triggerPress(cc, down, shiftHeld ? "undo" : "minus");
      return;
    }

    // '+' button (CC 81): plus (Shift -> redo)
    if (cc === cfg.plusCc) {
      triggerPress(cc, down, shiftHeld ? "redo" : "plus");
      return;
    }

    // PLAY/STOP (CC 76, pulse-only 127): play/stop toggle; double-tap Stop (<=300ms) = panic; Shift = play_continue
    if (cc === cfg.playCc) {
      if (down) {
        if (shiftHeld) {
          lastStopSentMs = -10000;
          assumedStoppedUntilMs = -10000;
          pulsePress("play_continue", true);
        } else {
          const isPlaying = !!(lastState && lastState.playing) && (now >= assumedStoppedUntilMs);
          if (isPlaying) {
            lastStopSentMs = now;
            assumedStoppedUntilMs = now + 500;
            pulsePress("stop", true);
          } else if ((now - lastStopSentMs) <= DOUBLE_TAP_STOP_MS) {
            lastStopSentMs = -10000;
            assumedStoppedUntilMs = -10000;
            host.notice("PANIC");
            pulsePress("panic", true);
          } else {
            lastStopSentMs = -10000;
            assumedStoppedUntilMs = -10000;
            pulsePress("play", true);
          }
        }
      }
      return;
    }

    // RECORD (CC 77, pulse-only 127): SeqRecord (Shift -> Quantize / Time Correct)
    if (cc === cfg.recordCc) {
      pulsePress(shiftHeld ? "quantize" : "record", down);
      return;
    }

    // OVERDUB (CC 78, pulse-only 127): configurable (default sample_record; Shift -> rec_quantize)
    if (cc === cfg.overdubCc) {
      pulsePress(shiftHeld ? cfg.overdubShiftAction : cfg.overdubAction, down);
      return;
    }

    // LOOP (CC 74, pulse-only 127): Loop (Shift + LOOP is MPK4's hardware GLOBAL menu -> ignore when shifted)
    if (cc === cfg.loopCc) {
      if (!shiftHeld) {
        pulsePress("loop", down);
      }
      return;
    }

    // UNDO (CC 73, pulse-only 127): undo (Shift -> redo)
    if (cc === cfg.undoCc) {
      pulsePress(shiftHeld ? "redo" : "undo", down);
      return;
    }

    // TAP TEMPO (CC 82, momentary 127/0): tap_tempo (Shift -> metronome pulse)
    if (cc === cfg.tapTempoCc) {
      if (down && shiftHeld) {
        pulsePress("metronome", true);
      } else if (down || pressedControlByCc[cc]) {
        triggerPress(cc, down, "tap_tempo");
      }
      return;
    }
  }

  function handlePluginCc(cc, val) {
    if (cc >= cfg.knobBaseCc && cc < cfg.knobBaseCc + 8) {
      const index = cc - cfg.knobBaseCc;
      const now = host.nowMs();
      // Echo suppression against DAW turns and 0x12 pre-seeding
      if ((now - lastKnobDawMs[index]) < ECHO_SUPPRESS_MS) return;
      if ((now - lastKnobSeedMs[index]) < ECHO_SUPPRESS_MS) return;

      lastSeededVals[index] = val & 0x7f;
      host.action("knob_set", { index: index, value: val & 0x7f, fine: false, layer: knobLayer });
      hudKnobIndex = index;
      hudUntilMs = now + cfg.oledHudMs;
      renderOled(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Periodic Timer (Heartbeat + Menu Probe + Deferred 0x71 Flush + HUD Timeout)
  // ---------------------------------------------------------------------------
  function onTick() {
    if (!connected) return;
    const now = host.nowMs();

    // Probe native menu close every 500ms if preempted
    if (cfg.oledEnabled && nativeUiOpen && (now - lastProbeMs) >= PROBE_SCREEN_MS) {
      probeScreen();
      return;
    }

    // Proactive 0x19 OLED keepalive heartbeat
    if (cfg.oledEnabled && ownershipLocked && !nativeUiOpen && (now - lastHeartbeatMs) >= cfg.heartbeatMs) {
      sendKeepalive();
    }

    if (!cfg.oledEnabled || nativeUiOpen) return;

    // Flush deferred bottom strip in Home View
    if (oledMode === "home" && deferredHostDraw && now >= deferredReadyMs) {
      const theme = buildTheme(lastState);
      paintBottomStrip(toRgb565(theme.bodyBg), true);
      deferredHostDraw = false;
      return;
    }

    // Flush deferred/throttled HUD 0x71 blits or exit expired HUD back to Home View
    if (oledMode === "hud") {
      if (hudKnobIndex < 0 || now >= hudUntilMs) {
        hudKnobIndex = -1;
        hudDirty = false;
        deferredHostDraw = false;
        renderHomeView(lastState, false, false);
      } else if (deferredHostDraw && now >= deferredReadyMs) {
        flushKnobHudPixels(lastState, hudKnobIndex, true);
      } else if (!deferredHostDraw && hudDirty && (now - lastHudBlitMs) >= HUD_BLIT_MIN_MS) {
        flushKnobHudPixels(lastState, hudKnobIndex, false);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Host Lifecycle Callbacks
  // ---------------------------------------------------------------------------
  host.onConnect(function (info) {
    connected = true;
    availablePorts = (info && info.ports) ? info.ports : {};
    devId = 0x00;
    currentOledPort = cfg.oledPort;
    ownershipLocked = false;
    nativeUiOpen = false;
    probing = false;
    shiftHeld = false;
    knobLayer = "page";
    lastSentBpm = -1;
    lastSeedContextKey = "";
    lastPadVel.fill(-1);
    lastSeededVals.fill(-1);
    invalidateOled();

    // 1. Universal Device Inquiry (live-verified: FW v1.43 replies on sw_control)
    if (availablePorts.sw_control) {
      sendPacket("sw_control", makeDeviceInquiry());
    } else {
      sendOled(makeDeviceInquiry());
    }

    // 2. Auto-select hardware slot via 0x62 (default 2=PLUGIN so 0x1C(0x01) suppresses MK4's knob popup)
    if (cfg.autoSelectSlot === 1 || cfg.autoSelectSlot === 2) {
      sendOled(makeSelectSlotSysEx(cfg.autoSelectSlot));
    }

    // 3. Claim OLED immediately and render initial state
    if (cfg.oledEnabled) {
      claimOled();
      if (lastState) renderOled(true);
    }

    // 4. Start periodic tick for 0x19 heartbeat, deferred 0x71 blits, menu probe & HUD timeout
    if (tickTimerId !== null) {
      host.clearInterval(tickTimerId);
    }
    tickTimerId = host.setInterval(TICK_MS, onTick);

    host.log("mpk4: connected (oledPort=" + activeOledPort() + ")");
  });

  host.onDisconnect(function () {
    if (tickTimerId !== null) {
      host.clearInterval(tickTimerId);
      tickTimerId = null;
    }
    if (cfg.padLedsEnabled && availablePorts.midi) {
      for (let i = 0; i < 16; i++) {
        sendPacket("midi", [0x96, 36 + i, 0]);
      }
    }
    releaseOled();
    connected = false;
    availablePorts = {};
    nativeUiOpen = false;
    probing = false;
    shiftHeld = false;
    lastStopSentMs = -10000;
    assumedStoppedUntilMs = -10000;
    lastSentBpm = -1;
    lastSeedContextKey = "";
    lastPadVel.fill(-1);
    lastSeededVals.fill(-1);
    host.log("mpk4: disconnected");
  });

  function onMidiPacket(bytes, role) {
    if (!connected || !bytes || bytes.length === 0) return;

    // SysEx on any listened control port (Identity Reply, 0x2D slot switch, 0x19 heartbeat / menu preemption)
    if (bytes[0] === 0xf0) {
      handleSysEx(bytes);
      return;
    }

    // Channel Control Change (0xB0..0xBF)
    if (bytes.length >= 3 && (bytes[0] & 0xf0) === 0xb0) {
      const cc = bytes[1] & 0x7f;
      const val = bytes[2] & 0x7f;
      if (role === "daw") {
        handleDawCc(cc, val);
      } else if (role === "plugin") {
        handlePluginCc(cc, val);
      }
    }
  }

  // Listen only on control ports so musical notes/aftertouch on "midi" never enter JS
  host.onMidi("daw", onMidiPacket);
  host.onMidi("plugin", onMidiPacket);
  host.onMidi("sw_control", onMidiPacket);

  host.onState(function (state) {
    if (!state || typeof state !== "object") return;
    lastState = state;
    if (!connected) return;

    seedHardwareKnobs(state, false);
    updateTempoSync(state);
    updatePadLeds(state, false);
    renderOled(false);
  });
})();
