import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  PRESET_SIZE,
  mergeSettings,
  parseSettings,
  computeSettingsUpdates,
  parseSha256Sums,
  updateSha256Sums,
  buildMelodeePresetSysex,
  bytesToHex,
  formatBytes,
  diagnoseWrongFolder,
  validateArm64Elf,
} from '../web/lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('mergeSettings preserves key order, comments, and unrelated user settings', () => {
  const existing = [
    '# Melodee OS settings',
    'theme=dark',
    'midi_port=0',
    'custom_user_key=42',
    'pad_midi_in=0',
    '',
  ].join('\n');

  const merged = mergeSettings(existing, {
    midi_port: '1',
    midi_in_channel: '0',
    pad_midi_in: '1',
    usb_host_boot: '1',
  });

  assert.equal(
    merged,
    [
      '# Melodee OS settings',
      'theme=dark',
      'midi_port=1',
      'custom_user_key=42',
      'pad_midi_in=1',
      'midi_in_channel=0',
      'usb_host_boot=1',
      '',
    ].join('\n')
  );
});

test('mergeSettings handles empty input and CRLF line endings cleanly', () => {
  const fromEmpty = mergeSettings('', { midi_port: '1', usb_host_boot: '1' });
  assert.equal(fromEmpty, 'midi_port=1\nusb_host_boot=1\n');

  const fromCrlf = mergeSettings('a=1\r\nmidi_port=0\r\nb=2\r\n', { midi_port: '1' });
  assert.equal(fromCrlf, 'a=1\nmidi_port=1\nb=2\n');
});

test('parseSettings parses key=value pairs and ignores comments', () => {
  const parsed = parseSettings('# comment\nmidi_port=1\nusb_host_boot=0\npath=/a=b\n');
  assert.deepEqual(parsed, {
    midi_port: '1',
    usb_host_boot: '0',
    path: '/a=b',
  });
});

test('computeSettingsUpdates respects toggles independently', () => {
  assert.deepEqual(computeSettingsUpdates({ autoConfigure: true, usbHostBoot: true }), {
    midi_port: '1',
    midi_in_channel: '0',
    pad_midi_in: '1',
    usb_host_boot: '1',
  });
  assert.deepEqual(computeSettingsUpdates({ autoConfigure: true, usbHostBoot: false }), {
    midi_port: '1',
    midi_in_channel: '0',
    pad_midi_in: '1',
  });
  assert.deepEqual(computeSettingsUpdates({ autoConfigure: false, usbHostBoot: true }), {
    usb_host_boot: '1',
  });
  assert.deepEqual(computeSettingsUpdates({ autoConfigure: false, usbHostBoot: false }), {});
});

test('parseSha256Sums parses standard, binary (*), and ./ prefixed entries', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);
  const h3 = 'C'.repeat(64);
  const sample = [
    `${h1}  sample-base`,
    `${h2} *./VERSION`,
    '# comment line',
    `${h3}  app`,
    '',
  ].join('\n');

  const entries = parseSha256Sums(sample);
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map(({ hash, filename, normalizedPath }) => ({ hash, filename, normalizedPath })),
    [
      { hash: h1, filename: 'sample-base', normalizedPath: 'sample-base' },
      { hash: h2, filename: './VERSION', normalizedPath: 'VERSION' },
      { hash: 'c'.repeat(64), filename: 'app', normalizedPath: 'app' },
    ]
  );
});

test('updateSha256Sums replaces matching file hash in place and preserves other lines', () => {
  const oldHash = '1'.repeat(64);
  const keepHash = '2'.repeat(64);
  const newHash = 'f'.repeat(64);
  const existing = [
    `${keepHash}  VERSION`,
    `${oldHash}  sample-base`,
    `${keepHash}  app`,
    '',
  ].join('\n');

  const updated = updateSha256Sums(existing, 'sample-base', newHash);
  assert.equal(
    updated,
    [
      `${keepHash}  VERSION`,
      `${newHash}  sample-base`,
      `${keepHash}  app`,
      '',
    ].join('\n')
  );
});

test('updateSha256Sums appends entry when filename is missing and rejects invalid digests', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);
  const updated = updateSha256Sums(`${h1}  VERSION\n`, 'sample-base', h2);
  assert.equal(updated, `${h1}  VERSION\n${h2}  sample-base\n`);

  assert.throws(() => updateSha256Sums('', 'sample-base', 'not-a-hash'), /Invalid SHA-256/);
});

test('buildMelodeePresetSysex produces valid 284-byte 7-bit SysEx packet', () => {
  const pkt = buildMelodeePresetSysex();
  assert.equal(pkt.length, PRESET_SIZE);
  assert.equal(pkt[0], 0xf0);
  assert.equal(pkt[1], 0x47);
  assert.equal(pkt[2], 0x7f);
  assert.equal(pkt[3], 0x5d);
  assert.equal(pkt[4], 0x64);
  assert.equal(pkt[7], 0x00);
  assert.equal(pkt[283], 0xf7);
  for (let i = 1; i < pkt.length - 1; i++) {
    assert.ok(pkt[i] <= 0x7f, `Non-7-bit byte at index ${i}: ${pkt[i]}`);
  }
  assert.throws(() => buildMelodeePresetSysex({ slot: 1 }), RangeError);
  assert.throws(() => buildMelodeePresetSysex({ slot: 2 }), RangeError);
  assert.throws(() => buildMelodeePresetSysex({ slot: 9 }), RangeError);
  assert.throws(() => buildMelodeePresetSysex({ knobMode: 2 }), RangeError);
});

test('buildMelodeePresetSysex matches Python tools/mpk4_melodee_setup.py byte-for-byte', () => {
  const pyHex = execFileSync(
    'python3',
    [
      '-c',
      'import sys; sys.path.insert(0, "tools"); from mpk4_melodee_setup import build_melodee_preset_sysex; print(build_melodee_preset_sysex().hex())',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  ).trim();

  const jsHex = bytesToHex(buildMelodeePresetSysex());
  assert.equal(jsHex.length, 284 * 2);
  assert.equal(jsHex, pyHex);

  // Also check custom slot=4, name, knobMode=1, padColor=21
  const pyCustomHex = execFileSync(
    'python3',
    [
      '-c',
      'import sys; sys.path.insert(0, "tools"); from mpk4_melodee_setup import build_melodee_preset_sysex; print(build_melodee_preset_sysex(slot=4, name="CUSTOM-4", knob_mode=1, pad_color=21).hex())',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  ).trim();

  const jsCustomHex = bytesToHex(
    buildMelodeePresetSysex({ slot: 4, name: 'CUSTOM-4', knobMode: 1, padColor: 21 })
  );
  assert.equal(jsCustomHex, pyCustomHex);
});

test('formatBytes and diagnoseWrongFolder return expected messages', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(18.5 * 1024 * 1024), '18.5 MB');

  assert.match(diagnoseWrongFolder('Melodee', ['settings', 'Controllers']), /top-level SD card root/);
  assert.match(diagnoseWrongFolder('autorun', ['melodee']), /up one level/);
  assert.match(diagnoseWrongFolder('melodee', ['sample-base', 'SHA256SUMS']), /up two levels/);
});

function makeElfHeader({ eiClass = 2, eiData = 1, eMachine = 0x00b7, length = 64 } = {}) {
  const buf = new Uint8Array(length);
  if (length >= 4) {
    buf[0] = 0x7f;
    buf[1] = 0x45; // E
    buf[2] = 0x4c; // L
    buf[3] = 0x46; // F
  }
  if (length > 4) buf[4] = eiClass;
  if (length > 5) buf[5] = eiData;
  if (length > 19) {
    buf[18] = eMachine & 0xff;
    buf[19] = (eMachine >> 8) & 0xff;
  }
  return buf;
}

test('validateArm64Elf accepts valid 64-bit little-endian AArch64 ELF', () => {
  const valid = makeElfHeader({ eiClass: 2, eiData: 1, eMachine: 0x00b7, length: 128 });
  assert.deepEqual(validateArm64Elf(valid), { ok: true });
  assert.deepEqual(validateArm64Elf(valid.buffer), { ok: true });
});

test('validateArm64Elf rejects gzipped file with clear hint', () => {
  const gz = new Uint8Array(128);
  gz[0] = 0x1f;
  gz[1] = 0x8b;
  const res = validateArm64Elf(gz);
  assert.equal(res.ok, false);
  assert.match(res.reason, /gzip/i);
});

test('validateArm64Elf rejects x86_64, 32-bit ARM, big-endian, non-ELF, and truncated buffers', () => {
  const x86 = validateArm64Elf(makeElfHeader({ eMachine: 0x003e }));
  assert.equal(x86.ok, false);
  assert.match(x86.reason, /x86_64/);

  const arm32 = validateArm64Elf(makeElfHeader({ eiClass: 1, eMachine: 0x0028 }));
  assert.equal(arm32.ok, false);
  assert.match(arm32.reason, /32-bit/);

  const bigEndian = validateArm64Elf(makeElfHeader({ eiData: 2 }));
  assert.equal(bigEndian.ok, false);
  assert.match(bigEndian.reason, /little-endian/i);

  const notElf = validateArm64Elf(new Uint8Array(128));
  assert.equal(notElf.ok, false);
  assert.match(notElf.reason, /ELF/i);

  const truncated = validateArm64Elf(makeElfHeader({ length: 32 }));
  assert.equal(truncated.ok, false);
  assert.match(truncated.reason, /too small/i);
});
