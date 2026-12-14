import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileExists, sha256File } from './utils.mjs';

export function getStatePaths(dataDir) {
  return {
    backupsDir: path.join(dataDir, 'backups'),
    stateDir: path.join(dataDir, 'state'),
    manifestPath: path.join(dataDir, 'state', 'manifest.json'),
  };
}

export async function readManifest(dataDir) {
  const { manifestPath } = getStatePaths(dataDir);
  if (!(await fileExists(manifestPath))) return null;
  const raw = await fsp.readFile(manifestPath, 'utf8');
  return JSON.parse(raw);
}

export async function writeManifest(dataDir, manifest) {
  const { stateDir, manifestPath } = getStatePaths(dataDir);
  await fsp.mkdir(stateDir, { recursive: true });
  const tmpPath = `${manifestPath}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await fsp.rename(tmpPath, manifestPath);
}

function sanitizeVersion(version) {
  return String(version || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Create an immutable backup keyed by version + SHA-256 prefix.
 * Never overwrites an existing backup; verifies integrity if already present.
 */
export async function ensureImmutableBackup({ asarPath, version, originalSha256, dataDir }) {
  const { backupsDir } = getStatePaths(dataDir);
  const folderName = `${sanitizeVersion(version)}_${originalSha256.slice(0, 12)}`;
  const backupFolder = path.join(backupsDir, folderName);
  const backupAsarPath = path.join(backupFolder, 'app.asar');
  const backupMetaPath = path.join(backupFolder, 'backup.meta.json');

  await fsp.mkdir(backupFolder, { recursive: true });

  if (await fileExists(backupAsarPath)) {
    const existingSha = await sha256File(backupAsarPath);
    if (existingSha !== originalSha256) {
      throw new Error(
        `Existing backup integrity mismatch at ${backupAsarPath}. Expected ${originalSha256}, got ${existingSha}.`,
      );
    }
    return {
      backupPath: backupAsarPath,
      created: false,
      sha256: existingSha,
    };
  }

  const tmpCopy = `${backupAsarPath}.tmp`;
  await fsp.copyFile(asarPath, tmpCopy);
  const copiedSha = await sha256File(tmpCopy);
  if (copiedSha !== originalSha256) {
    await fsp.rm(tmpCopy, { force: true });
    throw new Error('Backup copy verification failed (SHA-256 mismatch).');
  }
  await fsp.rename(tmpCopy, backupAsarPath);

  await fsp.writeFile(
    backupMetaPath,
    JSON.stringify(
      {
        version,
        originalSha256,
        sourcePath: asarPath,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  return {
    backupPath: backupAsarPath,
    created: true,
    sha256: copiedSha,
  };
}

/**
 * Classify current installation status against local manifest and injection markers.
 */
export function classifyPatchStatus({ currentSha256, hasInjectionMarkers, manifest }) {
  if (!manifest || manifest.state === 'RESTORED') {
    if (hasInjectionMarkers) {
      return {
        status: 'MODIFIED_UNKNOWN',
        detail: 'Injection markers found in app.asar without an active manifest record.',
      };
    }
    return {
      status: 'CLEAN',
      detail: 'Official unpatched app.asar.',
    };
  }

  if (manifest.patchedSha256 === currentSha256 && hasInjectionMarkers) {
    return {
      status: 'PATCHED',
      detail: `Patched with antigravity-zh-patch v${manifest.patchVersion} (dict ${manifest.dictHash.slice(0, 12)}).`,
    };
  }

  if (manifest.originalSha256 === currentSha256 && !hasInjectionMarkers) {
    return {
      status: 'CLEAN',
      detail: 'Matches recorded official original SHA-256.',
    };
  }

  if (!hasInjectionMarkers && currentSha256 !== manifest.patchedSha256) {
    return {
      status: 'UPGRADED_OVERWRITTEN',
      detail:
        'app.asar no longer contains patch markers and hash changed — likely overwritten by an official Antigravity update.',
    };
  }

  return {
    status: 'MODIFIED_UNKNOWN',
    detail: 'app.asar hash does not match recorded original or patched SHA-256.',
  };
}

/**
 * Atomically restore the verified original app.asar from immutable backup.
 */
export async function restoreFromBackup({ asarPath, dataDir }) {
  const manifest = await readManifest(dataDir);
  if (!manifest || !manifest.backupPath || !manifest.originalSha256) {
    throw new Error('No recorded backup found in manifest. Nothing to restore.');
  }

  if (!(await fileExists(manifest.backupPath))) {
    throw new Error(`Backup file missing on disk: ${manifest.backupPath}`);
  }

  const backupSha = await sha256File(manifest.backupPath);
  if (backupSha !== manifest.originalSha256) {
    throw new Error(
      `Backup SHA-256 verification failed! Expected ${manifest.originalSha256}, got ${backupSha}. Refusing to restore.`,
    );
  }

  const targetTmp = `${asarPath}.agy-restore-tmp`;
  await fsp.copyFile(manifest.backupPath, targetTmp);
  const stagedSha = await sha256File(targetTmp);
  if (stagedSha !== manifest.originalSha256) {
    await fsp.rm(targetTmp, { force: true });
    throw new Error('Staged restore file failed SHA-256 verification.');
  }

  await fsp.rename(targetTmp, asarPath);

  const updatedManifest = {
    ...manifest,
    state: 'RESTORED',
    restoredAt: new Date().toISOString(),
  };
  await writeManifest(dataDir, updatedManifest);

  return {
    restoredPath: asarPath,
    originalSha256: manifest.originalSha256,
    version: manifest.appVersion,
  };
}
