import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import * as asar from '@electron/asar';
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import {
  expandWindowsEnv,
  fileExists,
  normalizeAsarPath,
  sha256File,
  toPlatformAsarPath,
} from './utils.mjs';

const execFileAsync = promisify(execFile);

const FUSE_STATE_LABELS = {
  [FuseState.ENABLE]: 'ENABLE',
  [FuseState.DISABLE]: 'DISABLE',
  [FuseState.REMOVED]: 'REMOVED',
  [FuseState.INHERIT]: 'INHERIT',
};

function labelFuseState(value) {
  return FUSE_STATE_LABELS[value] || `UNKNOWN(${String(value)})`;
}

export async function discoverInstallDir(explicitDir, config) {
  const candidates = explicitDir
    ? [path.resolve(expandWindowsEnv(explicitDir))]
    : (config.defaultCandidateDirs || [])
        .map((p) => expandWindowsEnv(p))
        .filter(Boolean)
        .map((p) => path.resolve(p));

  for (const dir of candidates) {
    for (const relAsar of config.asarRelativePaths || ['resources\\app.asar']) {
      const asarPath = path.join(dir, relAsar);
      if (await fileExists(asarPath)) {
        return {
          installDir: dir,
          asarPath,
          unpackedDir: `${asarPath}.unpacked`,
        };
      }
    }
  }

  return null;
}

export async function findExecutable(installDir, config) {
  for (const exeName of config.executableNames || ['Antigravity.exe']) {
    const candidate = path.join(installDir, exeName);
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Strictly read-only inspection of Electron Fuses on the host executable.
 * Never modifies the executable binary.
 */
export async function inspectFusesReadOnly(exePath) {
  if (!exePath || !(await fileExists(exePath))) {
    return {
      inspected: false,
      reason: 'EXECUTABLE_NOT_FOUND',
      values: null,
    };
  }

  try {
    const wire = await getCurrentFuseWire(exePath);
    const values = {
      RunAsNode: labelFuseState(wire[FuseV1Options.RunAsNode]),
      EnableCookieEncryption: labelFuseState(wire[FuseV1Options.EnableCookieEncryption]),
      EnableNodeOptionsEnvironmentVariable: labelFuseState(
        wire[FuseV1Options.EnableNodeOptionsEnvironmentVariable],
      ),
      EnableNodeCliInspectArguments: labelFuseState(
        wire[FuseV1Options.EnableNodeCliInspectArguments],
      ),
      EnableEmbeddedAsarIntegrityValidation: labelFuseState(
        wire[FuseV1Options.EnableEmbeddedAsarIntegrityValidation],
      ),
      OnlyLoadAppFromAsar: labelFuseState(wire[FuseV1Options.OnlyLoadAppFromAsar]),
    };

    return {
      inspected: true,
      reason: 'OK',
      values,
    };
  } catch (err) {
    return {
      inspected: false,
      reason: err?.message || 'FUSE_READ_ERROR',
      values: null,
    };
  }
}

export async function checkRunningProcesses(exeNames = ['Antigravity.exe']) {
  if (process.platform !== 'win32') {
    return { checked: false, running: [] };
  }

  const running = [];
  for (const name of exeNames) {
    try {
      const { stdout } = await execFileAsync('tasklist', [
        '/FI',
        `IMAGENAME eq ${name}`,
        '/FO',
        'CSV',
        '/NH',
      ]);
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.toLowerCase().startsWith(`"${name.toLowerCase()}"`));
      if (lines.length > 0) {
        running.push({ name, count: lines.length });
      }
    } catch {
      // Ignore tasklist failure and let caller know check was partial
    }
  }
  return { checked: true, running };
}

export function locatePreloadEntry(normalizedEntries, config) {
  const entrySet = new Set(normalizedEntries);

  // 1. Check explicit prioritized candidates
  for (const candidate of config.preloadCandidates || []) {
    const norm = normalizeAsarPath(candidate);
    if (entrySet.has(norm)) {
      return { entry: norm, matchedBy: 'candidate' };
    }
  }

  // 2. Fallback heuristic outside node_modules
  const fallbackMatches = normalizedEntries.filter((entry) => {
    if (entry.startsWith('node_modules/') || entry.includes('/node_modules/')) return false;
    return /(^|\/)preload(\/index)?\.(c|m)?js$/i.test(entry);
  });

  if (fallbackMatches.length === 1) {
    return { entry: fallbackMatches[0], matchedBy: 'heuristic' };
  }

  return {
    entry: null,
    matchedBy: fallbackMatches.length > 1 ? 'ambiguous' : 'not_found',
    candidatesFound: fallbackMatches,
  };
}

export async function inspectAsarArchive(asarPath, config) {
  asar.uncacheAll();
  const stat = await fsp.stat(asarPath);
  const sha256 = await sha256File(asarPath);
  const rawEntries = asar.listPackage(asarPath, { isPack: false });
  const normalizedEntries = rawEntries.map(normalizeAsarPath);

  let appMeta = { name: 'unknown', version: 'unknown' };
  if (normalizedEntries.includes('package.json')) {
    try {
      const pkgBuf = asar.extractFile(asarPath, 'package.json');
      const pkg = JSON.parse(pkgBuf.toString('utf8'));
      appMeta = {
        name: pkg.name || 'unknown',
        version: pkg.version || 'unknown',
        main: pkg.main || null,
      };
    } catch {
      // Keep fallback unknown metadata
    }
  }

  const preloadLookup = locatePreloadEntry(normalizedEntries, config);
  let hasInjectionMarkers = false;
  let injectedHeaderComment = null;

  if (preloadLookup.entry) {
    const preloadText = asar
      .extractFile(asarPath, toPlatformAsarPath(preloadLookup.entry))
      .toString('utf8');
    const { begin, end } = config.injectionMarkers;
    const beginIdx = preloadText.indexOf(begin);
    const endIdx = preloadText.indexOf(end);
    if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
      hasInjectionMarkers = true;
      const snippet = preloadText.slice(beginIdx, endIdx);
      const commentMatch = snippet.match(/\/\/\s*antigravity-zh-patch[^\r\n]*/);
      injectedHeaderComment = commentMatch ? commentMatch[0].trim() : null;
    }
  }

  const unpackedDirExists = await fileExists(`${asarPath}.unpacked`);
  const updateConfigExists = await fileExists(path.join(path.dirname(asarPath), 'app-update.yml'));

  return {
    asarPath,
    sizeBytes: stat.size,
    sha256,
    entryCount: normalizedEntries.length,
    appMeta,
    preload: preloadLookup,
    hasInjectionMarkers,
    injectedHeaderComment,
    unpackedDirExists,
    updateConfigExists,
  };
}

/**
 * Full Phase 0 read-only installation probe with strict security gating.
 */
export async function probeInstallation({ appDir, config, skipProcessCheck = false }) {
  const discovered = await discoverInstallDir(appDir, config);
  if (!discovered) {
    return {
      found: false,
      canSafelyPatch: false,
      blockReasons: ['INSTALL_DIR_NOT_FOUND'],
      message: 'Could not locate Antigravity installation containing resources/app.asar. Specify --app-dir <path>.',
    };
  }

  const exePath = await findExecutable(discovered.installDir, config);
  const fuses = await inspectFusesReadOnly(exePath);
  const asarInfo = await inspectAsarArchive(discovered.asarPath, config);
  const processes = skipProcessCheck
    ? { checked: false, running: [] }
    : await checkRunningProcesses(config.executableNames);

  const blockReasons = [];

  if (fuses.inspected && fuses.values?.EnableEmbeddedAsarIntegrityValidation === 'ENABLE') {
    blockReasons.push('ASAR_INTEGRITY_FUSE_ENABLED');
  }
  if (!asarInfo.preload.entry) {
    blockReasons.push(
      asarInfo.preload.matchedBy === 'ambiguous'
        ? 'PRELOAD_ENTRY_AMBIGUOUS'
        : 'PRELOAD_ENTRY_NOT_FOUND',
    );
  }
  if (processes.running.length > 0) {
    blockReasons.push('APP_PROCESS_RUNNING');
  }

  return {
    found: true,
    installDir: discovered.installDir,
    exePath,
    fuses,
    asar: asarInfo,
    processes,
    canSafelyPatch: blockReasons.length === 0,
    blockReasons,
  };
}
