/**
 * Pure, zero-dependency ES module utilities for the Melodee MPK Mini 4
 * Web SD-Card Installer. Shared between browser (web/installer.js) and
 * Node.js unit tests (tests/test_web_installer.mjs).
 */

export const AKAI_MFG_ID = 0x47;
export const MPK4_MODEL_ID = 0x5d;
export const PRESET_SIZE = 284;

export const DEFAULT_KNOB_LABELS = Object.freeze([
  'Knob 1',
  'Knob 2',
  'Knob 3',
  'Knob 4',
  'Knob 5',
  'Knob 6',
  'Knob 7',
  'Knob 8',
]);

// Clean 284-byte Slot 2 (PLUGIN) base template extracted from physical MPK Mini IV hardware.
// Matches tools/mpk4_melodee_setup.py DEFAULT_PRESET_TEMPLATE byte-for-byte.
export const DEFAULT_PRESET_TEMPLATE = Object.freeze([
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
]);

export const BASE_MIDI_SETTINGS = Object.freeze({
  midi_port: '1',
  midi_in_channel: '0',
  pad_midi_in: '1',
});

/**
 * Build a 284-byte 0x64 SysEx preset for Akai MPK Mini IV
 * (slot 0 = Active RAM, or 3..8 = USER1..USER6).
 * Matches tools/mpk4_melodee_setup.py build_melodee_preset_sysex byte-for-byte.
 *
 * @param {object} [options]
 * @param {number} [options.slot=0]
 * @param {string} [options.name='MELODEE']
 * @param {string[]} [options.knobLabels=DEFAULT_KNOB_LABELS]
 * @param {number} [options.knobMode=0] 0 = Absolute, 1 = Relative
 * @param {number} [options.padColor=41] 7-bit Akai LED color index
 * @returns {Uint8Array}
 */
export function buildMelodeePresetSysex({
  slot = 0,
  name = 'MELODEE',
  knobLabels = DEFAULT_KNOB_LABELS,
  knobMode = 0,
  padColor = 41,
} = {}) {
  if (!Number.isInteger(slot) || (slot !== 0 && (slot < 3 || slot > 8))) {
    throw new RangeError(
      `Slot ${slot} is not writable; use 0 (RAM) or 3..8 (USER1..USER6) to protect DAW/PLUGIN slots`
    );
  }
  if (knobMode !== 0 && knobMode !== 1) {
    throw new RangeError(
      `Unsupported knobMode=${knobMode}; expected 0 (Absolute) or 1 (Relative)`
    );
  }

  const pkt = new Uint8Array(DEFAULT_PRESET_TEMPLATE);
  pkt[0] = 0xf0;
  pkt[1] = AKAI_MFG_ID;
  pkt[2] = 0x7f;
  pkt[3] = MPK4_MODEL_ID;
  pkt[4] = 0x64;
  pkt[5] = 0x02;
  pkt[6] = 0x14;
  pkt[7] = slot & 0x7f;

  // Preset name (bytes 8..23, 16-byte null-padded 7-bit ASCII)
  const trimmedName = String(name).slice(0, 16);
  for (let i = 0; i < 16; i++) {
    pkt[8 + i] = i < trimmedName.length ? trimmedName.charCodeAt(i) & 0x7f : 0x00;
  }

  // Ch 1 keys (0-indexed 0), Ch 10 pads (0-indexed 9)
  pkt[24] = 0x00;
  pkt[25] = 0x09;

  // 16 Pads at offset 37 + p*5: Notes 36..51, PC 32..47, CC 0..15, Mode 12, Color
  const color7bit = padColor & 0x7f;
  for (let p = 0; p < 16; p++) {
    const off = 37 + p * 5;
    pkt[off] = 36 + p;
    pkt[off + 1] = 32 + p;
    pkt[off + 2] = p;
    pkt[off + 3] = 12;
    pkt[off + 4] = color7bit;
  }

  // 8 Knobs at offset 117 + k*20: CC 24..31, Min 0, Max 127, Mode, 16-byte label
  const labels = Array.from(knobLabels);
  for (let k = 0; k < 8; k++) {
    const off = 117 + k * 20;
    pkt[off] = 24 + k;
    pkt[off + 1] = 0x00;
    pkt[off + 2] = 0x7f;
    pkt[off + 3] = knobMode & 0x7f;
    const lbl = (k < labels.length ? String(labels[k]) : `Knob ${k + 1}`).slice(0, 16);
    for (let n = 0; n < 16; n++) {
      pkt[off + 4 + n] = n < lbl.length ? lbl.charCodeAt(n) & 0x7f : 0x00;
    }
  }

  pkt[283] = 0xf7;

  if (pkt.length !== PRESET_SIZE) {
    throw new Error(`Expected ${PRESET_SIZE} bytes, got ${pkt.length}`);
  }
  for (let i = 1; i < pkt.length - 1; i++) {
    if (pkt[i] > 0x7f) {
      throw new Error(`Non-7-bit byte 0x${pkt[i].toString(16)} generated at index ${i}`);
    }
  }
  return pkt;
}

/**
 * Parse Melodee/settings key=value text into a plain object.
 * Ignores blank lines and `#` comments.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseSettings(text) {
  const result = {};
  if (!text) return result;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.trimStart().startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx);
    const val = line.slice(eqIdx + 1);
    result[key] = val;
  }
  return result;
}

/**
 * Non-destructively merge key=value updates into Melodee/settings text,
 * preserving comments, blank lines, unrelated keys, and key ordering.
 * Matches tools/mpk4_melodee_setup.py merge_settings_text.
 *
 * @param {string} existingText
 * @param {Record<string, string>} updates
 * @returns {string}
 */
export function mergeSettings(existingText, updates) {
  const lines = existingText ? existingText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : [];
  const remaining = new Map(Object.entries(updates));
  const outLines = [];

  for (const line of lines) {
    const eqIdx = line.indexOf('=');
    if (eqIdx !== -1 && !line.trimStart().startsWith('#')) {
      const key = line.slice(0, eqIdx);
      if (remaining.has(key)) {
        outLines.push(`${key}=${remaining.get(key)}`);
        remaining.delete(key);
        continue;
      }
    }
    outLines.push(line);
  }

  for (const [key, val] of remaining.entries()) {
    outLines.push(`${key}=${val}`);
  }

  return outLines.length > 0 ? `${outLines.join('\n')}\n` : '';
}

/**
 * Compute settings key/value updates from installer toggle state.
 *
 * @param {{ autoConfigure?: boolean, usbHostBoot?: boolean }} options
 * @returns {Record<string, string>}
 */
export function computeSettingsUpdates({ autoConfigure = true, usbHostBoot = true } = {}) {
  const updates = {};
  if (autoConfigure) {
    Object.assign(updates, BASE_MIDI_SETTINGS);
  }
  if (usbHostBoot) {
    updates.usb_host_boot = '1';
  }
  return updates;
}

/**
 * Parse a GNU-style SHA256SUMS file into structured entries.
 * Supports `<hash>  <filename>`, `<hash> *<filename>`, and `./` prefixes.
 *
 * @param {string} text
 * @returns {Array<{ hash: string, filename: string, normalizedPath: string, rawLine: string }>}
 */
export function parseSha256Sums(text) {
  if (!text) return [];
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([0-9a-fA-F]{64})(\s+\*?)(.+)$/);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const filename = match[3].trim();
    const normalizedPath = filename.replace(/^\.\//, '');
    entries.push({ hash, filename, normalizedPath, rawLine: line });
  }
  return entries;
}

/**
 * Update (or append) a filename's SHA-256 entry in a SHA256SUMS text file,
 * preserving all other entries, comments, separators, and ordering.
 *
 * @param {string} existingText
 * @param {string} filename
 * @param {string} newHash
 * @returns {string}
 */
export function updateSha256Sums(existingText, filename, newHash) {
  const cleanHash = String(newHash).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanHash)) {
    throw new Error(`Invalid SHA-256 hex digest: "${newHash}"`);
  }
  const targetNorm = filename.replace(/^\.\//, '');
  const lines = existingText ? existingText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : [];
  let replaced = false;

  const outLines = lines.map((line) => {
    const match = line.match(/^([0-9a-fA-F]{64})(\s+\*?)(.+)$/);
    if (!match) return line;
    const sep = match[2];
    const entryName = match[3].trim();
    const entryNorm = entryName.replace(/^\.\//, '');
    if (entryNorm === targetNorm) {
      replaced = true;
      return `${cleanHash}${sep}${entryName}`;
    }
    return line;
  });

  if (!replaced) {
    outLines.push(`${cleanHash}  ${targetNorm}`);
  }

  return `${outLines.join('\n')}\n`;
}

/**
 * Convert a Uint8Array or ArrayBuffer to lowercase hexadecimal string.
 *
 * @param {ArrayBuffer | Uint8Array} buffer
 * @returns {string}
 */
export function bytesToHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Format byte counts into human-readable MB / KB strings.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

/**
 * Diagnose why a chosen directory is not a valid Melodee SD card root
 * and return an actionable user-facing message.
 *
 * @param {string} dirName
 * @param {string[]} childNames
 * @returns {string}
 */
export function diagnoseWrongFolder(dirName, childNames) {
  const lowerName = String(dirName || '').toLowerCase();
  const childSet = new Set(childNames.map((n) => n.toLowerCase()));

  if (childSet.has('sample-base') && childSet.has('sha256sums')) {
    return `You selected the "${dirName}" binary directory inside autorun/. Go up two levels and select the top-level SD card root folder (for example, MPC_Sample).`;
  }
  if (lowerName === 'autorun' || childSet.has('melodee')) {
    return `You selected the "${dirName}" subfolder. Go up one level and select the top-level SD card root folder (for example, MPC_Sample).`;
  }
  if (lowerName === 'melodee' || childSet.has('settings') || childSet.has('controllers')) {
    return `You selected the "${dirName}" subfolder. Select the top-level SD card root folder (for example, MPC_Sample) that contains both Melodee/ and autorun/.`;
  }
  return `Folder "${dirName}" does not contain both Melodee/ and autorun/melodee/. Select the top-level Melodee SD card root folder (for example, MPC_Sample).`;
}

/**
 * Validate that a binary buffer is a 64-bit little-endian ARM64 (AArch64) ELF executable.
 * Rejects gzipped files, x86_64/32-bit binaries, and truncated/non-ELF files before SD writes.
 *
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateArm64Elf(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 64) {
    return {
      ok: false,
      reason: `Binary is too small (${bytes.byteLength} bytes; expected a 64-bit ARM64 ELF executable >= 64 bytes).`,
    };
  }
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return {
      ok: false,
      reason: 'File is gzip-compressed (.gz). Decompress it first or select the uncompressed ARM64 sample-base binary.',
    };
  }
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    return {
      ok: false,
      reason: 'File is not an ELF executable (missing 0x7F ELF header).',
    };
  }
  if (bytes[4] !== 2) {
    return {
      ok: false,
      reason: `Unsupported ELF class (${bytes[4] === 1 ? '32-bit' : bytes[4]}); expected 64-bit ARM64 (ELFCLASS64).`,
    };
  }
  if (bytes[5] !== 1) {
    return {
      ok: false,
      reason: `Unsupported ELF endianness (${bytes[5]}); expected little-endian (ELFDATA2LSB).`,
    };
  }
  const eMachine = bytes[18] | (bytes[19] << 8);
  if (eMachine !== 0x00b7) {
    const archHint = eMachine === 0x003e ? ' (x86_64)' : eMachine === 0x0028 ? ' (32-bit ARM)' : '';
    return {
      ok: false,
      reason: `Wrong CPU architecture e_machine=0x${eMachine.toString(16).padStart(4, '0')}${archHint}; expected ARM64 / AArch64 (0x00b7).`,
    };
  }
  return { ok: true };
}
