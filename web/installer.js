/**
 * Melodee SD-Card Web Installer — Browser Controller
 * Uses File System Access API (showDirectoryPicker), DecompressionStream('gzip'),
 * and Web Crypto SHA-256 verification. Zero backend, 100% local.
 */

import {
  buildMelodeePresetSysex,
  bytesToHex,
  computeSettingsUpdates,
  diagnoseWrongFolder,
  formatBytes,
  mergeSettings,
  parseSettings,
  parseSha256Sums,
  updateSha256Sums,
  validateArm64Elf,
} from './lib.js';

const $ = (id) => document.getElementById(id);

const ui = {
  browserNotice: $('browser-notice'),
  cliCommand: $('cli-command'),
  btnCopyCli: $('btn-copy-cli'),
  manifestVersion: $('manifest-version'),
  manifestSize: $('manifest-size'),
  manifestBase: $('manifest-base'),
  btnPickSd: $('btn-pick-sd'),
  btnRescanSd: $('btn-rescan-sd'),
  sdError: $('sd-error'),
  optBinary: $('opt-binary'),
  optBinaryMeta: $('opt-binary-meta'),
  localBinaryInput: $('local-binary-input'),
  btnClearLocalBinary: $('btn-clear-local-binary'),
  localBinaryStatus: $('local-binary-status'),
  optDriver: $('opt-driver'),
  optSettings: $('opt-settings'),
  optUsbHost: $('opt-usb-host'),
  optSysex: $('opt-sysex'),
  btnInstall: $('btn-install'),
  verifiedBanner: $('verified-banner'),
  verifiedTitle: $('verified-title'),
  verifiedDetail: $('verified-detail'),
  installErrorBanner: $('install-error-banner'),
  installErrorDetail: $('install-error-detail'),
  statusLed: $('status-led'),
  sdVolumeName: $('sd-volume-name'),
  statVersion: $('stat-version'),
  statApp: $('stat-app'),
  statBackup: $('stat-backup'),
  statDriver: $('stat-driver'),
  statMidiPort: $('stat-midi-port'),
  statUsbHost: $('stat-usb-host'),
  rollbackHint: $('rollback-hint'),
  btnRollback: $('btn-rollback'),
  verifyBadge: $('verify-badge'),
  progressLabel: $('progress-label'),
  progressBytes: $('progress-bytes'),
  progress: $('install-progress'),
  installLog: $('install-log'),
  srStatus: $('sr-status'),
  rollbackDialog: $('rollback-dialog'),
};

const state = {
  supported: false,
  manifest: null,
  sdRoot: null,
  sdValid: false,
  hasRollbackBackup: false,
  localBinaryFile: null,
  busy: false,
};

/* ==========================================================================
   Logging, Progress & Status Helpers
   ========================================================================== */

function announce(message) {
  ui.srStatus.textContent = '';
  requestAnimationFrame(() => {
    ui.srStatus.textContent = message;
  });
}

function logLine(message, level = 'info') {
  const now = new Date();
  const stamp = now.toTimeString().slice(0, 8);
  const el = document.createElement('div');
  el.className = `log-line log-${level}`;
  el.textContent = `[${stamp}] ${message}`;
  ui.installLog.appendChild(el);
  ui.installLog.scrollTop = ui.installLog.scrollHeight;
}

function clearLog() {
  ui.installLog.replaceChildren();
}

function setLed(mode) {
  ui.statusLed.className = 'led-dot';
  if (mode === 'ready') ui.statusLed.classList.add('led-amber');
  else if (mode === 'busy') ui.statusLed.classList.add('led-amber', 'led-pulse');
  else if (mode === 'verified') ui.statusLed.classList.add('led-mint');
  else if (mode === 'error') ui.statusLed.classList.add('led-coral');
  else ui.statusLed.classList.add('led-idle');
}

function setProgress(label, value, max = 100, bytesText = '') {
  ui.progressLabel.textContent = label;
  ui.progressBytes.textContent = bytesText;
  ui.progress.classList.remove('is-verified', 'is-error');
  if (value === null) {
    ui.progress.removeAttribute('value');
  } else {
    ui.progress.max = max;
    ui.progress.value = value;
  }
}

function setVerifyBadge(text, variant = '') {
  ui.verifyBadge.textContent = text;
  ui.verifyBadge.className = 'verify-badge mono';
  if (variant) ui.verifyBadge.classList.add(variant);
}

function hideBanners() {
  ui.verifiedBanner.hidden = true;
  ui.installErrorBanner.hidden = true;
}

function showSdError(message) {
  if (!message) {
    ui.sdError.hidden = true;
    ui.sdError.textContent = '';
    return;
  }
  ui.sdError.textContent = message;
  ui.sdError.hidden = false;
}

function updateActionButtons() {
  const anyOption =
    ui.optBinary.checked ||
    ui.optDriver.checked ||
    ui.optSettings.checked ||
    ui.optUsbHost.checked ||
    ui.optSysex.checked;

  const canInstallBinary =
    !ui.optBinary.checked || Boolean(state.localBinaryFile) || Boolean(state.manifest?.binaryUrl);

  ui.btnPickSd.disabled = !state.supported || state.busy;
  ui.btnRescanSd.disabled = !state.supported || state.busy || !state.sdRoot;
  ui.btnInstall.disabled = !state.supported || state.busy || !state.sdValid || !anyOption || !canInstallBinary;
  ui.btnRollback.disabled = !state.supported || state.busy || !state.sdValid || !state.hasRollbackBackup;
}

/* ==========================================================================
   File System Access & Crypto Helpers
   ========================================================================== */

async function sha256Hex(bufferOrBytes) {
  const digest = await crypto.subtle.digest('SHA-256', bufferOrBytes);
  return bytesToHex(digest);
}

async function getDirIfExists(parent, name) {
  try {
    return await parent.getDirectoryHandle(name, { create: false });
  } catch {
    return null;
  }
}

async function getFileIfExists(parent, name) {
  try {
    return await parent.getFileHandle(name, { create: false });
  } catch {
    return null;
  }
}

async function readTextIfExists(parent, name) {
  const fh = await getFileIfExists(parent, name);
  if (!fh) return null;
  const file = await fh.getFile();
  return await file.text();
}

async function readBytesFromPath(baseDir, relativePath) {
  const parts = relativePath.replace(/^\.\//, '').split('/').filter(Boolean);
  let dir = baseDir;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i], { create: false });
  }
  const fh = await dir.getFileHandle(parts[parts.length - 1], { create: false });
  const file = await fh.getFile();
  return new Uint8Array(await file.arrayBuffer());
}

async function ensureDirPath(root, segments) {
  let dir = root;
  for (const seg of segments) {
    dir = await dir.getDirectoryHandle(seg, { create: true });
  }
  return dir;
}

async function writeBytes(dirHandle, filename, data) {
  const fh = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fh.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      // Ignore secondary abort failures (e.g. disconnected SD card)
    }
    throw err;
  }
}

async function copyFile(srcDir, srcName, dstDir, dstName = srcName) {
  const srcHandle = await srcDir.getFileHandle(srcName, { create: false });
  const file = await srcHandle.getFile();
  const buf = await file.arrayBuffer();
  await writeBytes(dstDir, dstName, buf);
}

/**
 * Verify that a rollback backup directory (autorun/melodee.orig/) contains both
 * sample-base and SHA256SUMS and that sample-base matches its recorded SHA-256.
 */
async function verifyBackupComplete(origDir) {
  if (!origDir) return false;
  const sumsText = await readTextIfExists(origDir, 'SHA256SUMS');
  if (!sumsText) return false;
  const entries = parseSha256Sums(sumsText);
  const sampleEntry = entries.find((e) => e.normalizedPath === 'sample-base');
  if (!sampleEntry) return false;

  const sampleHandle = await getFileIfExists(origDir, 'sample-base');
  if (!sampleHandle) return false;
  const sampleFile = await sampleHandle.getFile();
  const sampleBytes = new Uint8Array(await sampleFile.arrayBuffer());
  const actualHash = await sha256Hex(sampleBytes);
  return actualHash === sampleEntry.hash;
}

/* ==========================================================================
   Manifest Loading
   ========================================================================== */

async function loadManifest() {
  try {
    const resp = await fetch('./releases/manifest.json', { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    state.manifest = data;

    ui.manifestVersion.textContent = data.version || (data.commit ? data.commit.slice(0, 7) : 'ready');
    ui.manifestSize.textContent = data.gzipSize
      ? `${formatBytes(data.gzipSize)} gz`
      : data.binarySize
        ? formatBytes(data.binarySize)
        : 'ready';
    ui.manifestBase.textContent = data.melodeeBaseCommit
      ? data.melodeeBaseCommit.slice(0, 7)
      : 'melodee';

    const gzLabel = data.gzipSize ? formatBytes(data.gzipSize) : '~18 MB';
    const verLabel = data.version || 'latest';
    ui.optBinaryMeta.textContent = `Downloads ${verLabel} (${gzLabel} compressed),`;
  } catch {
    state.manifest = null;
    ui.manifestVersion.textContent = 'Unavailable';
    ui.manifestSize.textContent = 'Use local file';
    ui.manifestBase.textContent = '—';
    ui.optBinaryMeta.textContent =
      'Release manifest not found at ./releases/manifest.json (select a local sample-base file below or uncheck binary install),';
  }
  updateActionButtons();
}

/* ==========================================================================
   Step 1: Pre-Flight SD Card Scan
   ========================================================================== */

function resetTelemetry() {
  ui.sdVolumeName.textContent = 'No card mounted';
  ui.statVersion.textContent = '—';
  ui.statApp.textContent = '—';
  ui.statBackup.textContent = '—';
  ui.statBackup.className = 'mono';
  ui.statDriver.textContent = '—';
  ui.statDriver.className = 'mono';
  ui.statMidiPort.textContent = '—';
  ui.statUsbHost.textContent = '—';
  ui.rollbackHint.innerHTML = 'Available once <code>autorun/melodee.orig/</code> exists.';
  state.sdValid = false;
  state.hasRollbackBackup = false;
  setLed('idle');
}

async function scanSdCard(rootHandle) {
  showSdError('');
  hideBanners();

  const childNames = [];
  for await (const [name] of rootHandle.entries()) {
    childNames.push(name);
  }

  const melodeeDir = await getDirIfExists(rootHandle, 'Melodee');
  const autorunDir = await getDirIfExists(rootHandle, 'autorun');
  const autorunMelodeeDir = autorunDir ? await getDirIfExists(autorunDir, 'melodee') : null;

  if (!melodeeDir || !autorunMelodeeDir) {
    resetTelemetry();
    const msg = diagnoseWrongFolder(rootHandle.name, childNames);
    showSdError(msg);
    setLed('error');
    logLine(msg, 'err');
    announce(msg);
    updateActionButtons();
    return false;
  }

  // Read-only telemetry inspection
  const versionText = (await readTextIfExists(autorunMelodeeDir, 'VERSION'))?.trim() || 'Unknown';
  const appText = (await readTextIfExists(autorunMelodeeDir, 'app'))?.trim() || 'sample-base';
  const origBackupDir = await getDirIfExists(autorunDir, 'melodee.orig');
  const hasBackup = Boolean(origBackupDir && (await getFileIfExists(origBackupDir, 'sample-base')));

  const controllersDir = await getDirIfExists(melodeeDir, 'Controllers');
  const mpk4Dir = controllersDir ? await getDirIfExists(controllersDir, 'akai-mpk-mini-4') : null;
  const hasDriver = Boolean(mpk4Dir && (await getFileIfExists(mpk4Dir, 'driver.js')));

  const settingsText = (await readTextIfExists(melodeeDir, 'settings')) || '';
  const settings = parseSettings(settingsText);

  state.sdValid = true;
  state.hasRollbackBackup = hasBackup;

  ui.sdVolumeName.textContent = rootHandle.name;
  ui.statVersion.textContent = versionText;
  ui.statApp.textContent = appText;

  ui.statBackup.textContent = hasBackup ? 'Present (melodee.orig)' : 'Not yet created';
  ui.statBackup.className = hasBackup ? 'mono val-good' : 'mono';

  ui.statDriver.textContent = hasDriver ? 'Installed' : 'Not installed';
  ui.statDriver.className = hasDriver ? 'mono val-good' : 'mono val-warn';

  ui.statMidiPort.textContent = settings.midi_port !== undefined ? settings.midi_port : '(unset)';
  ui.statUsbHost.textContent = settings.usb_host_boot !== undefined ? settings.usb_host_boot : '(unset)';

  ui.rollbackHint.innerHTML = hasBackup
    ? 'Backup detected in <code>autorun/melodee.orig/</code>.'
    : 'Created automatically on first binary install.';

  ui.btnRescanSd.hidden = false;
  setLed('ready');
  setProgress('Ready to install', 0, 100, '');
  setVerifyBadge('Ready');
  logLine(
    `Scanned "${rootHandle.name}" — VERSION=${versionText}, app=${appText}, backup=${hasBackup ? 'yes' : 'no'}, driver=${hasDriver ? 'yes' : 'no'}.`,
    'ok'
  );
  announce(`SD card ${rootHandle.name} scanned and ready.`);
  updateActionButtons();
  return true;
}

async function handlePickSd() {
  try {
    const dirHandle = await window.showDirectoryPicker({
      id: 'mpc-sample-sd',
      mode: 'readwrite',
    });
    state.sdRoot = dirHandle;
    await scanSdCard(dirHandle);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    const msg = `Could not open folder: ${err?.message || err}`;
    showSdError(msg);
    logLine(msg, 'err');
  }
}

/* ==========================================================================
   Streaming Download + Gzip Decompression + Pre-Write Verification
   ========================================================================== */

async function downloadAndVerifyBinary() {
  if (state.localBinaryFile) {
    setProgress('Reading local sample-base…', null, 100, formatBytes(state.localBinaryFile.size));
    logLine(
      `Reading local override "${state.localBinaryFile.name}" (${formatBytes(state.localBinaryFile.size)})…`
    );
    const bytes = new Uint8Array(await state.localBinaryFile.arrayBuffer());
    const elfCheck = validateArm64Elf(bytes);
    if (!elfCheck.ok) {
      throw new Error(`Invalid local sample-base binary: ${elfCheck.reason}`);
    }
    const hash = await sha256Hex(bytes);
    logLine(`Local sample-base validated (ARM64 ELF, SHA-256: ${hash.slice(0, 12)}…).`, 'ok');
    return { bytes, sha256: hash, sourceLabel: state.localBinaryFile.name };
  }

  if (!state.manifest || !state.manifest.binaryUrl || !state.manifest.binarySha256) {
    throw new Error('Release manifest is missing binaryUrl or binarySha256.');
  }

  const url = `./${state.manifest.binaryUrl.replace(/^\.?\//, '')}`;
  logLine(`Downloading ${state.manifest.binaryUrl}…`);

  const resp = await fetch(url, { cache: 'no-store' });
  if (!resp.ok || !resp.body) {
    throw new Error(`Failed to fetch ${url} (HTTP ${resp.status})`);
  }

  const headerLen = Number(resp.headers.get('content-length')) || 0;
  const totalBytes = headerLen || Number(state.manifest.gzipSize) || 0;
  let downloadedBytes = 0;

  const progressStream = new TransformStream({
    transform(chunk, controller) {
      downloadedBytes += chunk.byteLength;
      if (totalBytes > 0) {
        const pct = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100));
        setProgress(
          'Downloading & decompressing sample-base…',
          pct,
          100,
          `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
        );
      } else {
        setProgress(
          'Downloading & decompressing sample-base…',
          null,
          100,
          formatBytes(downloadedBytes)
        );
      }
      controller.enqueue(chunk);
    },
  });

  const decompressedStream = resp.body
    .pipeThrough(progressStream)
    .pipeThrough(new DecompressionStream('gzip'));

  const reader = decompressedStream.getReader();
  const chunks = [];
  let totalDecompressed = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalDecompressed += value.byteLength;
  }

  const binaryBytes = new Uint8Array(totalDecompressed);
  let offset = 0;
  for (const chunk of chunks) {
    binaryBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  setProgress(
    'Verifying download SHA-256…',
    100,
    100,
    `${formatBytes(downloadedBytes)} → ${formatBytes(totalDecompressed)}`
  );

  const computedHash = await sha256Hex(binaryBytes);
  const expectedHash = state.manifest.binarySha256.trim().toLowerCase();

  if (computedHash !== expectedHash) {
    throw new Error(
      `Download SHA-256 mismatch! Expected ${expectedHash}, got ${computedHash}. Aborted before modifying SD card.`
    );
  }

  const elfCheck = validateArm64Elf(binaryBytes);
  if (!elfCheck.ok) {
    throw new Error(`Downloaded sample-base failed ARM64 ELF validation: ${elfCheck.reason}`);
  }

  logLine(
    `Download verified (ARM64 ELF, ${formatBytes(totalDecompressed)}, SHA-256 ${computedHash.slice(0, 12)}…).`,
    'ok'
  );
  return { bytes: binaryBytes, sha256: computedHash, sourceLabel: state.manifest.version || 'release' };
}

/* ==========================================================================
   Post-Write SD Card SHA256SUMS Verification
   ========================================================================== */

async function verifyAllSha256Sums(autorunMelodeeDir) {
  setProgress('Verifying SD card SHA256SUMS…', null, 100, '');
  const sumsText = await readTextIfExists(autorunMelodeeDir, 'SHA256SUMS');
  if (!sumsText) {
    throw new Error('autorun/melodee/SHA256SUMS is missing on the SD card.');
  }

  const entries = parseSha256Sums(sumsText);
  if (entries.length === 0) {
    throw new Error('autorun/melodee/SHA256SUMS contains no valid SHA-256 entries.');
  }

  logLine(`Re-reading and verifying ${entries.length} files in autorun/melodee/SHA256SUMS…`);

  let passed = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    setProgress(
      `Verifying ${entry.normalizedPath} (${i + 1}/${entries.length})…`,
      Math.round(((i + 1) / entries.length) * 100),
      100,
      `${i + 1} / ${entries.length} files`
    );

    let fileBytes;
    try {
      fileBytes = await readBytesFromPath(autorunMelodeeDir, entry.normalizedPath);
    } catch {
      throw new Error(`Verification failed: missing file autorun/melodee/${entry.normalizedPath}`);
    }

    const actualHash = await sha256Hex(fileBytes);
    if (actualHash !== entry.hash) {
      throw new Error(
        `SHA-256 mismatch on ${entry.normalizedPath}: expected ${entry.hash.slice(0, 12)}…, read back ${actualHash.slice(0, 12)}…`
      );
    }

    passed++;
    logLine(`  [OK] ${entry.normalizedPath} (${actualHash.slice(0, 12)}…)`, 'ok');
  }

  return { passed, total: entries.length };
}

/* ==========================================================================
   Step 3: One-Click Install Flow
   ========================================================================== */

async function handleInstall() {
  if (!state.sdRoot || !state.sdValid || state.busy) return;

  state.busy = true;
  hideBanners();
  clearLog();
  setLed('busy');
  setVerifyBadge('Working…');
  updateActionButtons();

  const doBinary = ui.optBinary.checked;
  const doDriver = ui.optDriver.checked;
  const doSettings = ui.optSettings.checked;
  const doUsbHost = ui.optUsbHost.checked;
  const doSysex = ui.optSysex.checked;

  try {
    // 1. Pre-flight: download & verify remote assets BEFORE touching the SD card
    let binaryPayload = null;
    if (doBinary) {
      binaryPayload = await downloadAndVerifyBinary();
    }

    let driverFiles = null;
    if (doDriver) {
      setProgress('Fetching MPK Mini 4 driver files…', null, 100, '');
      const files = state.manifest?.controllerFiles || [
        'controllers/akai-mpk-mini-4/controller.json',
        'controllers/akai-mpk-mini-4/driver.js',
      ];
      driverFiles = [];
      for (const relPath of files) {
        const resp = await fetch(`./${relPath.replace(/^\.?\//, '')}`, { cache: 'no-store' });
        if (!resp.ok) {
          throw new Error(`Failed to fetch ${relPath} (HTTP ${resp.status})`);
        }
        const name = relPath.split('/').pop();
        const bytes = new Uint8Array(await resp.arrayBuffer());
        driverFiles.push({ name, bytes });
      }
      logLine(`Fetched ${driverFiles.length} driver files (controller.json, driver.js).`, 'ok');
    }

    const autorunDir = await state.sdRoot.getDirectoryHandle('autorun', { create: false });
    const autorunMelodeeDir = await autorunDir.getDirectoryHandle('melodee', { create: false });
    const melodeeDir = await state.sdRoot.getDirectoryHandle('Melodee', { create: false });

    // 2. Binary backup + write + SHA256SUMS update
    if (doBinary && binaryPayload) {
      const existingOrig = await getDirIfExists(autorunDir, 'melodee.orig');
      const existingBackupValid = existingOrig ? await verifyBackupComplete(existingOrig) : false;

      if (!existingBackupValid) {
        setProgress('Backing up original Melodee to autorun/melodee.orig/…', null, 100, '');
        logLine(
          existingOrig
            ? 'Existing autorun/melodee.orig/ backup is incomplete; recreating rollback backup…'
            : 'Creating one-time rollback backup in autorun/melodee.orig/…'
        );
        const origDir = await autorunDir.getDirectoryHandle('melodee.orig', { create: true });
        for (const fname of ['SHA256SUMS', 'VERSION', 'sample-base']) {
          if (await getFileIfExists(autorunMelodeeDir, fname)) {
            await copyFile(autorunMelodeeDir, fname, origDir, fname);
            logLine(`  Backed up ${fname} → autorun/melodee.orig/${fname}`, 'muted');
          }
        }
        setProgress('Verifying rollback backup integrity…', null, 100, '');
        const verifiedBackup = await verifyBackupComplete(origDir);
        if (!verifiedBackup) {
          throw new Error(
            'Rollback backup verification failed: autorun/melodee.orig/sample-base did not match autorun/melodee.orig/SHA256SUMS. Aborted before modifying autorun/melodee/sample-base.'
          );
        }
        logLine('Verified autorun/melodee.orig/ rollback backup (SHA-256 OK).', 'ok');
      } else {
        logLine('Existing autorun/melodee.orig/ backup verified (SHA-256 OK) and preserved untouched.', 'muted');
      }

      setProgress('Writing autorun/melodee/sample-base…', null, 100, formatBytes(binaryPayload.bytes.byteLength));
      logLine(`Writing autorun/melodee/sample-base (${formatBytes(binaryPayload.bytes.byteLength)})…`);
      await writeBytes(autorunMelodeeDir, 'sample-base', binaryPayload.bytes);

      const oldSums = (await readTextIfExists(autorunMelodeeDir, 'SHA256SUMS')) || '';
      const newSums = updateSha256Sums(oldSums, 'sample-base', binaryPayload.sha256);
      await writeBytes(autorunMelodeeDir, 'SHA256SUMS', newSums);
      logLine('Updated autorun/melodee/SHA256SUMS.', 'ok');
    }

    // 3. Controller driver install
    if (doDriver && driverFiles) {
      setProgress('Writing Akai MPK Mini 4 driver…', null, 100, '');
      const driverDir = await ensureDirPath(melodeeDir, ['Controllers', 'akai-mpk-mini-4']);
      for (const f of driverFiles) {
        await writeBytes(driverDir, f.name, f.bytes);
      }
      logLine('Installed Melodee/Controllers/akai-mpk-mini-4/{controller.json, driver.js}.', 'ok');
    }

    // 4. Settings backup + non-destructive merge
    const settingsUpdates = computeSettingsUpdates({
      autoConfigure: doSettings,
      usbHostBoot: doUsbHost,
    });
    if (Object.keys(settingsUpdates).length > 0) {
      setProgress('Updating Melodee/settings…', null, 100, '');
      const existingSettings = (await readTextIfExists(melodeeDir, 'settings')) || '';
      const mergedSettings = mergeSettings(existingSettings, settingsUpdates);

      if (existingSettings && mergedSettings !== existingSettings) {
        const hasSettingsBak = Boolean(await getFileIfExists(melodeeDir, 'settings.bak'));
        if (!hasSettingsBak) {
          await writeBytes(melodeeDir, 'settings.bak', existingSettings);
          logLine('Backed up existing Melodee/settings → Melodee/settings.bak.', 'muted');
        }
      }
      await writeBytes(melodeeDir, 'settings', mergedSettings);
      logLine(`Merged Melodee/settings (${Object.keys(settingsUpdates).join(', ')}).`, 'ok');
    }

    // 5. Fallback 284-byte SysEx preset export
    if (doSysex) {
      setProgress('Generating 284-byte SysEx preset…', null, 100, '');
      const syxBytes = buildMelodeePresetSysex({ slot: 0 });
      const syxDir = await ensureDirPath(melodeeDir, ['SysEx']);
      await writeBytes(syxDir, 'mpk4-melodee.syx', syxBytes);
      logLine(`Exported 284-byte preset → Melodee/SysEx/mpk4-melodee.syx.`, 'ok');
    }

    // 6. Post-write verification of EVERY file in autorun/melodee/SHA256SUMS
    const { passed, total } = await verifyAllSha256Sums(autorunMelodeeDir);

    // Refresh card telemetry without clearing the verified banner
    await refreshTelemetryQuietly(state.sdRoot);

    setProgress('Verification complete', 100, 100, `${passed} / ${total} SHA-256 verified`);
    ui.progress.classList.add('is-verified');
    setLed('verified');
    setVerifyBadge(`${passed}/${total} SHA-256 OK`, 'is-verified');

    ui.verifiedTitle.textContent = 'Installed & Verified — Safe to Eject';
    ui.verifiedDetail.textContent = `All ${passed}/${total} files in autorun/melodee/SHA256SUMS passed post-write SHA-256 verification. You can safely eject your SD card.`;
    ui.verifiedBanner.hidden = false;

    logLine(`All ${passed}/${total} checksums verified. Safe to eject SD card.`, 'ok');
    announce(`Installation complete. All ${passed} of ${total} SHA-256 checksums verified. Safe to eject.`);
  } catch (err) {
    const msg = err?.message || String(err);
    setProgress('Installation failed', 100, 100, 'Error');
    ui.progress.classList.add('is-error');
    setLed('error');
    setVerifyBadge('Failed', 'is-error');
    ui.installErrorDetail.textContent = msg;
    ui.installErrorBanner.hidden = false;
    logLine(`ERROR: ${msg}`, 'err');
    announce(`Installation halted: ${msg}`);
  } finally {
    state.busy = false;
    updateActionButtons();
  }
}

async function refreshTelemetryQuietly(rootHandle) {
  const melodeeDir = await getDirIfExists(rootHandle, 'Melodee');
  const autorunDir = await getDirIfExists(rootHandle, 'autorun');
  const autorunMelodeeDir = autorunDir ? await getDirIfExists(autorunDir, 'melodee') : null;
  if (!melodeeDir || !autorunMelodeeDir) return;

  const versionText = (await readTextIfExists(autorunMelodeeDir, 'VERSION'))?.trim() || 'Unknown';
  const appText = (await readTextIfExists(autorunMelodeeDir, 'app'))?.trim() || 'sample-base';
  const origBackupDir = await getDirIfExists(autorunDir, 'melodee.orig');
  const hasBackup = Boolean(origBackupDir && (await getFileIfExists(origBackupDir, 'sample-base')));
  const controllersDir = await getDirIfExists(melodeeDir, 'Controllers');
  const mpk4Dir = controllersDir ? await getDirIfExists(controllersDir, 'akai-mpk-mini-4') : null;
  const hasDriver = Boolean(mpk4Dir && (await getFileIfExists(mpk4Dir, 'driver.js')));
  const settings = parseSettings((await readTextIfExists(melodeeDir, 'settings')) || '');

  state.hasRollbackBackup = hasBackup;
  ui.statVersion.textContent = versionText;
  ui.statApp.textContent = appText;
  ui.statBackup.textContent = hasBackup ? 'Present (melodee.orig)' : 'Not yet created';
  ui.statBackup.className = hasBackup ? 'mono val-good' : 'mono';
  ui.statDriver.textContent = hasDriver ? 'Installed' : 'Not installed';
  ui.statDriver.className = hasDriver ? 'mono val-good' : 'mono val-warn';
  ui.statMidiPort.textContent = settings.midi_port !== undefined ? settings.midi_port : '(unset)';
  ui.statUsbHost.textContent = settings.usb_host_boot !== undefined ? settings.usb_host_boot : '(unset)';
  ui.rollbackHint.innerHTML = hasBackup
    ? 'Backup detected in <code>autorun/melodee.orig/</code>.'
    : 'Created automatically on first binary install.';
}

/* ==========================================================================
   One-Click Rollback (Restore Original Melodee)
   ========================================================================== */

async function performRollback() {
  if (!state.sdRoot || !state.sdValid || !state.hasRollbackBackup || state.busy) return;

  state.busy = true;
  hideBanners();
  clearLog();
  setLed('busy');
  setVerifyBadge('Restoring…');
  updateActionButtons();

  try {
    const autorunDir = await state.sdRoot.getDirectoryHandle('autorun', { create: false });
    const origDir = await autorunDir.getDirectoryHandle('melodee.orig', { create: false });
    const melodeeBinDir = await autorunDir.getDirectoryHandle('melodee', { create: false });

    setProgress('Verifying autorun/melodee.orig/ backup before restore…', null, 100, '');
    if (!(await verifyBackupComplete(origDir))) {
      throw new Error(
        'Cannot restore: autorun/melodee.orig/ is incomplete or its sample-base does not match SHA256SUMS.'
      );
    }

    for (const fname of ['sample-base', 'SHA256SUMS', 'VERSION']) {
      if (await getFileIfExists(origDir, fname)) {
        setProgress(`Restoring ${fname}…`, null, 100, '');
        logLine(`Restoring autorun/melodee.orig/${fname} → autorun/melodee/${fname}…`);
        await copyFile(origDir, fname, melodeeBinDir, fname);
      }
    }

    const { passed, total } = await verifyAllSha256Sums(melodeeBinDir);
    await refreshTelemetryQuietly(state.sdRoot);

    setProgress('Rollback verified', 100, 100, `${passed} / ${total} SHA-256 verified`);
    ui.progress.classList.add('is-verified');
    setLed('verified');
    setVerifyBadge(`${passed}/${total} Restored`, 'is-verified');

    ui.verifiedTitle.textContent = 'Original Melodee Restored & Verified — Safe to Eject';
    ui.verifiedDetail.textContent = `Restored from autorun/melodee.orig/ and verified all ${passed}/${total} SHA-256 checksums.`;
    ui.verifiedBanner.hidden = false;

    logLine(`Rollback complete (${passed}/${total} checksums verified).`, 'ok');
    announce(`Original Melodee restored and verified.`);
  } catch (err) {
    const msg = err?.message || String(err);
    setProgress('Rollback failed', 100, 100, 'Error');
    ui.progress.classList.add('is-error');
    setLed('error');
    setVerifyBadge('Failed', 'is-error');
    ui.installErrorDetail.textContent = msg;
    ui.installErrorBanner.hidden = false;
    logLine(`ROLLBACK ERROR: ${msg}`, 'err');
    announce(`Rollback failed: ${msg}`);
  } finally {
    state.busy = false;
    updateActionButtons();
  }
}

/* ==========================================================================
   Dialog Light-Dismiss Fallback (per Modern Web Guidance)
   ========================================================================== */

function setupDialogFallbacks() {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    ui.rollbackDialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, ui.rollbackDialog);
    });
    ui.rollbackDialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, ui.rollbackDialog)) {
        ui.rollbackDialog.close('cancel');
      }
    });
  }
}

/* ==========================================================================
   Initialization
   ========================================================================== */

function init() {
  state.supported =
    typeof window.showDirectoryPicker === 'function' &&
    typeof window.DecompressionStream === 'function' &&
    Boolean(window.crypto?.subtle);

  if (!state.supported) {
    ui.browserNotice.hidden = false;
    setProgress('Unsupported browser — use Chrome, Edge, Brave, or Arc', 0, 100, '');
    setVerifyBadge('Unsupported', 'is-error');
    logLine('File System Access API or DecompressionStream unavailable in this browser.', 'warn');
  }

  ui.btnCopyCli.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(ui.cliCommand.textContent.trim());
      ui.btnCopyCli.textContent = 'Copied';
      announce('CLI command copied to clipboard.');
      setTimeout(() => {
        ui.btnCopyCli.textContent = 'Copy command';
      }, 1800);
    } catch {
      ui.btnCopyCli.textContent = 'Select & copy';
    }
  });

  ui.btnPickSd.addEventListener('click', handlePickSd);
  ui.btnRescanSd.addEventListener('click', () => {
    if (state.sdRoot) scanSdCard(state.sdRoot);
  });

  for (const toggle of [ui.optBinary, ui.optDriver, ui.optSettings, ui.optUsbHost, ui.optSysex]) {
    toggle.addEventListener('change', updateActionButtons);
  }

  ui.localBinaryInput.addEventListener('change', () => {
    const file = ui.localBinaryInput.files?.[0] || null;
    state.localBinaryFile = file;
    if (file) {
      ui.localBinaryStatus.textContent = `Using local file: ${file.name} (${formatBytes(file.size)})`;
      ui.btnClearLocalBinary.hidden = false;
      ui.optBinary.checked = true;
    } else {
      ui.localBinaryStatus.textContent = 'No local override selected; will stream from GitHub Pages release.';
      ui.btnClearLocalBinary.hidden = true;
    }
    updateActionButtons();
  });

  ui.btnClearLocalBinary.addEventListener('click', () => {
    ui.localBinaryInput.value = '';
    state.localBinaryFile = null;
    ui.localBinaryStatus.textContent = 'No local override selected; will stream from GitHub Pages release.';
    ui.btnClearLocalBinary.hidden = true;
    updateActionButtons();
  });

  ui.btnInstall.addEventListener('click', handleInstall);

  ui.btnRollback.addEventListener('click', () => {
    ui.rollbackDialog.returnValue = '';
    ui.rollbackDialog.showModal();
  });

  ui.rollbackDialog.addEventListener('close', () => {
    const choice = ui.rollbackDialog.returnValue;
    ui.rollbackDialog.returnValue = '';
    if (choice === 'confirm') {
      performRollback();
    }
  });

  setupDialogFallbacks();
  updateActionButtons();
  loadManifest();
}

init();
