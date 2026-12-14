import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as asar from '@electron/asar';
import { buildInjectionSnippet } from '../runtime/bundle-builder.mjs';
import {
  classifyPatchStatus,
  ensureImmutableBackup,
  readManifest,
  restoreFromBackup,
  writeManifest,
} from './backup.mjs';
import { compileDictionaries } from './dict-compiler.mjs';
import { probeInstallation } from './probe.mjs';
import {
  fileExists,
  loadPatchPackageMeta,
  normalizeAsarPath,
  sha256File,
  toPlatformAsarPath,
} from './utils.mjs';

/**
 * Strip any previously injected marker block cleanly to guarantee idempotency.
 */
export function stripExistingInjection(sourceText, markers) {
  const { begin, end } = markers;
  const beginIdx = sourceText.indexOf(begin);
  if (beginIdx === -1) return sourceText;
  const endIdx = sourceText.indexOf(end, beginIdx + begin.length);
  if (endIdx === -1) {
    throw new Error('Corrupted partial injection marker detected in preload script.');
  }
  const before = sourceText.slice(0, beginIdx).replace(/\r?\n$/, '');
  const after = sourceText.slice(endIdx + end.length).replace(/^\r?\n/, '');
  return after.length > 0 ? `${before}\n${after}` : before;
}

/**
 * Flatten ASAR header JSON tree into createPackageFromStreams input entries,
 * preserving directories, symlinks, file order, executable modes, and `unpacked` flags.
 */
async function collectAsarStreams({
  headerNode,
  prefix,
  parentUnpacked = false,
  sourceAsarPath,
  unpackedBaseDir,
  targetEntryPath,
  modifiedBuffer,
  streams,
}) {
  const filesMap = headerNode?.files || {};
  for (const [name, meta] of Object.entries(filesMap)) {
    const relPath = prefix ? `${prefix}/${name}` : name;
    const isUnpacked = Boolean(meta.unpacked || parentUnpacked);

    if (meta.files) {
      streams.push({
        type: 'directory',
        path: relPath,
        unpacked: isUnpacked,
      });
      await collectAsarStreams({
        headerNode: meta,
        prefix: relPath,
        parentUnpacked: isUnpacked,
        sourceAsarPath,
        unpackedBaseDir,
        targetEntryPath,
        modifiedBuffer,
        streams,
      });
    } else if (typeof meta.link === 'string') {
      streams.push({
        type: 'link',
        path: relPath,
        symlink: meta.link,
        unpacked: isUnpacked,
        stat: { mode: 0o644 },
        streamGenerator: () => Readable.from(Buffer.alloc(0)),
      });
    } else {
      const mode = meta.executable ? 0o755 : 0o644;
      if (relPath === targetEntryPath) {
        streams.push({
          type: 'file',
          path: relPath,
          unpacked: isUnpacked,
          stat: { size: modifiedBuffer.length, mode },
          streamGenerator: () => Readable.from(modifiedBuffer),
        });
      } else if (isUnpacked && unpackedBaseDir) {
        const diskPath = path.join(unpackedBaseDir, relPath);
        const diskStat = await fsp.stat(diskPath);
        streams.push({
          type: 'file',
          path: relPath,
          unpacked: true,
          stat: { size: diskStat.size, mode: diskStat.mode || mode },
          streamGenerator: () => fs.createReadStream(diskPath),
        });
      } else {
        const fileBuf = asar.extractFile(sourceAsarPath, toPlatformAsarPath(relPath));
        streams.push({
          type: 'file',
          path: relPath,
          unpacked: isUnpacked,
          stat: { size: fileBuf.length, mode },
          streamGenerator: () => Readable.from(fileBuf),
        });
      }
    }
  }
}

export async function repackAsarWithModifiedFile({
  sourceAsarPath,
  unpackedBaseDir,
  targetEntryPath,
  modifiedBuffer,
  outputAsarPath,
}) {
  asar.uncacheAll();
  const { header } = asar.getRawHeader(sourceAsarPath);
  const streams = [];

  await collectAsarStreams({
    headerNode: header,
    prefix: '',
    sourceAsarPath,
    unpackedBaseDir,
    targetEntryPath: normalizeAsarPath(targetEntryPath),
    modifiedBuffer,
    streams,
  });

  await asar.createPackageFromStreams(outputAsarPath, streams);
  asar.uncacheAll();
}

export async function getStatus({ appDir, dataDir, config, skipProcessCheck = false }) {
  const probe = await probeInstallation({ appDir, config, skipProcessCheck });
  const manifest = await readManifest(dataDir);

  if (!probe.found) {
    return {
      probe,
      manifest,
      classification: {
        status: 'NOT_FOUND',
        detail: probe.message,
      },
    };
  }

  const classification = classifyPatchStatus({
    currentSha256: probe.asar.sha256,
    hasInjectionMarkers: probe.asar.hasInjectionMarkers,
    manifest,
  });

  return {
    probe,
    manifest,
    classification,
  };
}

export async function applyPatch({
  appDir,
  dataDir,
  dictDir,
  config,
  dryRun = false,
  skipProcessCheck = false,
}) {
  const statusInfo = await getStatus({ appDir, dataDir, config, skipProcessCheck });
  const { probe, manifest, classification } = statusInfo;

  if (!probe.found) {
    throw new Error(probe.message);
  }

  const effectiveBlockReasons = dryRun
    ? probe.blockReasons.filter((r) => r !== 'APP_PROCESS_RUNNING')
    : probe.blockReasons;

  if (effectiveBlockReasons.length > 0) {
    const reasons = effectiveBlockReasons.join(', ');
    if (effectiveBlockReasons.includes('ASAR_INTEGRITY_FUSE_ENABLED')) {
      throw new Error(
        `Safety gate blocked [${reasons}]: Antigravity.exe has EnableEmbeddedAsarIntegrityValidation enabled. Refusing to tamper with executable security fuses.`,
      );
    }
    if (effectiveBlockReasons.includes('APP_PROCESS_RUNNING')) {
      throw new Error(
        `Safety gate blocked [${reasons}]: Antigravity is currently running. Please fully close the application before applying the patch.`,
      );
    }
    throw new Error(`Safety gate blocked [${reasons}]. Run inspect for details.`);
  }

  if (classification.status === 'MODIFIED_UNKNOWN') {
    throw new Error(
      `Refusing to patch: ${classification.detail} Restore the original official app.asar first.`,
    );
  }

  // Compile and audit dictionaries before touching anything
  const compiledDict = await compileDictionaries(dictDir);
  const pkgMeta = await loadPatchPackageMeta();
  const injectionSnippet = await buildInjectionSnippet({
    compiledDict,
    runtimeConfig: config.runtime,
    markers: config.injectionMarkers,
    patchVersion: pkgMeta.version,
  });

  // Determine clean base ASAR source (never stack patches on an already-patched file)
  let cleanSourceAsar = probe.asar.asarPath;
  let originalSha256 = probe.asar.sha256;
  let backupPath = null;

  if (classification.status === 'PATCHED') {
    if (!manifest?.backupPath || !(await fileExists(manifest.backupPath))) {
      throw new Error('Manifest indicates PATCHED state, but original backup file is missing.');
    }
    const verifiedBackupSha = await sha256File(manifest.backupPath);
    if (verifiedBackupSha !== manifest.originalSha256) {
      throw new Error('Stored backup failed SHA-256 verification. Aborting re-patch.');
    }
    cleanSourceAsar = manifest.backupPath;
    originalSha256 = manifest.originalSha256;
    backupPath = manifest.backupPath;
  }

  const preloadEntry = probe.asar.preload.entry;
  const originalPreloadBuf = asar.extractFile(cleanSourceAsar, toPlatformAsarPath(preloadEntry));
  const cleanPreloadText = stripExistingInjection(
    originalPreloadBuf.toString('utf8'),
    config.injectionMarkers,
  );
  const patchedPreloadText = `${cleanPreloadText}${injectionSnippet}`;
  const patchedPreloadBuf = Buffer.from(patchedPreloadText, 'utf8');

  if (dryRun) {
    return {
      dryRun: true,
      installDir: probe.installDir,
      asarPath: probe.asar.asarPath,
      appVersion: probe.asar.appMeta.version,
      preloadEntry,
      currentStatus: classification.status,
      dictMeta: compiledDict.meta,
      originalPreloadBytes: originalPreloadBuf.length,
      patchedPreloadBytes: patchedPreloadBuf.length,
    };
  }

  // Ensure immutable backup exists before modifying live app.asar
  if (!backupPath) {
    const backupRes = await ensureImmutableBackup({
      asarPath: probe.asar.asarPath,
      version: probe.asar.appMeta.version,
      originalSha256,
      dataDir,
    });
    backupPath = backupRes.backupPath;
  }

  const tmpWorkDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-zh-repack-'));
  const tmpBuiltAsar = path.join(tmpWorkDir, 'app.asar');
  const stagedTargetAsar = `${probe.asar.asarPath}.agy-tmp`;

  try {
    await repackAsarWithModifiedFile({
      sourceAsarPath: cleanSourceAsar,
      unpackedBaseDir: probe.asar.unpackedDirExists ? `${probe.asar.asarPath}.unpacked` : null,
      targetEntryPath: preloadEntry,
      modifiedBuffer: patchedPreloadBuf,
      outputAsarPath: tmpBuiltAsar,
    });

    // Self-verify rebuilt archive before replacing real file
    const verifyPreload = asar
      .extractFile(tmpBuiltAsar, toPlatformAsarPath(preloadEntry))
      .toString('utf8');
    if (
      !verifyPreload.includes(config.injectionMarkers.begin) ||
      !verifyPreload.includes(config.injectionMarkers.end)
    ) {
      throw new Error('Post-build verification failed: markers missing in rebuilt app.asar.');
    }
    asar.uncacheAll();

    await fsp.copyFile(tmpBuiltAsar, stagedTargetAsar);
    const patchedSha256 = await sha256File(stagedTargetAsar);
    await fsp.rename(stagedTargetAsar, probe.asar.asarPath);

    const newManifest = {
      state: 'PATCHED',
      installDir: probe.installDir,
      asarPath: probe.asar.asarPath,
      appVersion: probe.asar.appMeta.version,
      preloadEntry,
      originalSha256,
      patchedSha256,
      backupPath,
      patchVersion: pkgMeta.version,
      dictHash: compiledDict.meta.hash,
      dictExactCount: compiledDict.meta.exactCount,
      dictPatternCount: compiledDict.meta.patternCount,
      appliedAt: new Date().toISOString(),
    };
    await writeManifest(dataDir, newManifest);

    return {
      dryRun: false,
      ...newManifest,
    };
  } catch (err) {
    await fsp.rm(stagedTargetAsar, { force: true }).catch(() => {});
    throw err;
  } finally {
    await fsp.rm(tmpWorkDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function restorePatch({ appDir, dataDir, config, skipProcessCheck = false }) {
  const probe = await probeInstallation({ appDir, config, skipProcessCheck });
  if (!probe.found) {
    throw new Error(probe.message);
  }
  if (probe.processes.running.length > 0) {
    throw new Error('Antigravity is currently running. Please fully close it before restoring.');
  }
  asar.uncacheAll();
  return restoreFromBackup({
    asarPath: probe.asar.asarPath,
    dataDir,
  });
}
