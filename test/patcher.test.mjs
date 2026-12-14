import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as asar from '@electron/asar';
import { applyPatch, getStatus, restorePatch } from '../src/core/patcher.mjs';
import { probeInstallation } from '../src/core/probe.mjs';
import { loadConfig, PROJECT_ROOT, sha256File, toPlatformAsarPath } from '../src/core/utils.mjs';

async function createFakeAntigravityInstall({ version = '2.40.0', includeUnpacked = true } = {}) {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-fake-install-'));
  const srcDir = path.join(rootDir, '_asar_src');
  const resourcesDir = path.join(rootDir, 'resources');
  const asarPath = path.join(resourcesDir, 'app.asar');

  await fsp.mkdir(path.join(srcDir, 'dist', 'actuator'), { recursive: true });
  await fsp.mkdir(path.join(srcDir, 'native'), { recursive: true });
  await fsp.mkdir(resourcesDir, { recursive: true });

  await fsp.writeFile(
    path.join(srcDir, 'package.json'),
    JSON.stringify({ name: 'antigravity', version, main: 'dist/main.js' }, null, 2),
  );
  await fsp.writeFile(path.join(srcDir, 'dist', 'main.js'), 'console.log("main");\n');
  await fsp.writeFile(
    path.join(srcDir, 'dist', 'preload.js'),
    'window.__ORIGINAL_PRELOAD_RAN__ = true;\n',
  );
  await fsp.writeFile(
    path.join(srcDir, 'dist', 'actuator', 'rendererProxy.js'),
    'export const proxyVersion = 2;\n',
  );
  await fsp.writeFile(path.join(srcDir, 'native', 'addon.node'), Buffer.from('FAKE_NATIVE_BINARY'));

  await asar.createPackageWithOptions(srcDir, asarPath, {
    unpack: includeUnpacked ? '*.node' : undefined,
  });
  await fsp.rm(srcDir, { recursive: true, force: true });

  return { rootDir, resourcesDir, asarPath };
}

test('full lifecycle: inspect -> dry-run -> apply -> execute injected IIFE -> idempotent re-apply -> upgrade overwrite -> restore', async () => {
  const config = await loadConfig();
  const dictDir = path.join(PROJECT_ROOT, 'dictionaries');
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-patch-data-'));
  const fakeApp = await createFakeAntigravityInstall({ version: '2.40.0', includeUnpacked: true });

  try {
    const originalSha = await sha256File(fakeApp.asarPath);

    // 1. Inspect (read-only)
    const probe = await probeInstallation({
      appDir: fakeApp.rootDir,
      config,
      skipProcessCheck: true,
    });
    assert.equal(probe.found, true);
    assert.equal(probe.canSafelyPatch, true);
    assert.equal(probe.asar.appMeta.version, '2.40.0');
    assert.equal(probe.asar.preload.entry, 'dist/preload.js');
    assert.equal(probe.asar.unpackedDirExists, true);

    // 2. Dry-run leaves app.asar untouched
    const dryRes = await applyPatch({
      appDir: fakeApp.rootDir,
      dataDir,
      dictDir,
      config,
      dryRun: true,
      skipProcessCheck: true,
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(await sha256File(fakeApp.asarPath), originalSha);

    // 3. Apply patch
    const applyRes = await applyPatch({
      appDir: fakeApp.rootDir,
      dataDir,
      dictDir,
      config,
      skipProcessCheck: true,
    });
    assert.equal(applyRes.dryRun, false);
    assert.equal(applyRes.originalSha256, originalSha);
    assert.notEqual(applyRes.patchedSha256, originalSha);

    // Verify unpacked native entry is preserved in header and untouched on disk
    const headerAfter = asar.getRawHeader(fakeApp.asarPath).header;
    assert.equal(headerAfter.files.native.files['addon.node'].unpacked, true);
    const nativeDiskContent = await fsp.readFile(
      path.join(fakeApp.resourcesDir, 'app.asar.unpacked', 'native', 'addon.node'),
      'utf8',
    );
    assert.equal(nativeDiskContent, 'FAKE_NATIVE_BINARY');

    // 4. Execute injected preload IIFE inside an isolated VM to verify zero syntax/runtime errors
    const injectedPreload = asar
      .extractFile(fakeApp.asarPath, toPlatformAsarPath('dist/preload.js'))
      .toString('utf8');
    const textNode = { nodeType: 3, nodeValue: 'Settings', parentElement: null };
    const spanEl = {
      nodeType: 1,
      tagName: 'SPAN',
      childNodes: [textNode],
      parentElement: null,
      closest: () => null,
      getAttribute: () => null,
      setAttribute: () => {},
    };
    textNode.parentElement = spanEl;
    const bodyEl = {
      nodeType: 1,
      tagName: 'BODY',
      childNodes: [spanEl],
      parentElement: null,
      closest: () => null,
      getAttribute: () => null,
      setAttribute: () => {},
    };
    spanEl.parentElement = bodyEl;

    const mockWindow = {
      document: { body: bodyEl, readyState: 'complete' },
      localStorage: { getItem: () => null },
    };
    vm.runInNewContext(injectedPreload, { window: mockWindow });
    assert.equal(mockWindow.__ORIGINAL_PRELOAD_RAN__, true);
    assert.equal(mockWindow.__AGY_ZH_ACTIVE__, true);
    assert.equal(textNode.nodeValue, '设置');

    // 5. Idempotent second apply: still exactly one pair of markers
    const secondApply = await applyPatch({
      appDir: fakeApp.rootDir,
      dataDir,
      dictDir,
      config,
      skipProcessCheck: true,
    });
    assert.equal(secondApply.originalSha256, originalSha);
    const preloadAfterSecond = asar
      .extractFile(fakeApp.asarPath, toPlatformAsarPath('dist/preload.js'))
      .toString('utf8');
    const beginCount = preloadAfterSecond.split(config.injectionMarkers.begin).length - 1;
    const endCount = preloadAfterSecond.split(config.injectionMarkers.end).length - 1;
    assert.equal(beginCount, 1);
    assert.equal(endCount, 1);

    // 6. Restore and verify byte-for-byte SHA-256 match
    const restoreRes = await restorePatch({
      appDir: fakeApp.rootDir,
      dataDir,
      config,
      skipProcessCheck: true,
    });
    assert.equal(restoreRes.originalSha256, originalSha);
    assert.equal(await sha256File(fakeApp.asarPath), originalSha);

    const statusAfterRestore = await getStatus({
      appDir: fakeApp.rootDir,
      dataDir,
      config,
      skipProcessCheck: true,
    });
    assert.equal(statusAfterRestore.classification.status, 'CLEAN');

    // 7. Re-apply then simulate an official upgrade overwrite (v2.40.0 -> v2.41.0)
    await applyPatch({
      appDir: fakeApp.rootDir,
      dataDir,
      dictDir,
      config,
      skipProcessCheck: true,
    });

    const upgradedApp = await createFakeAntigravityInstall({ version: '2.41.0', includeUnpacked: true });
    try {
      await fsp.copyFile(upgradedApp.asarPath, fakeApp.asarPath);
      const statusAfterUpgrade = await getStatus({
        appDir: fakeApp.rootDir,
        dataDir,
        config,
        skipProcessCheck: true,
      });
      assert.equal(statusAfterUpgrade.classification.status, 'UPGRADED_OVERWRITTEN');
      assert.equal(statusAfterUpgrade.probe.asar.appMeta.version, '2.41.0');

      // Applying on top of newly upgraded official app.asar succeeds cleanly
      const upgradedSha = await sha256File(fakeApp.asarPath);
      const rePatched = await applyPatch({
        appDir: fakeApp.rootDir,
        dataDir,
        dictDir,
        config,
        skipProcessCheck: true,
      });
      assert.equal(rePatched.appVersion, '2.41.0');
      assert.equal(rePatched.originalSha256, upgradedSha);
    } finally {
      await fsp.rm(upgradedApp.rootDir, { recursive: true, force: true });
    }
  } finally {
    asar.uncacheAll();
    await fsp.rm(fakeApp.rootDir, { recursive: true, force: true });
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test('safety gate refuses to patch MODIFIED_UNKNOWN app.asar', async () => {
  const config = await loadConfig();
  const dictDir = path.join(PROJECT_ROOT, 'dictionaries');
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-unknown-data-'));
  const fakeApp = await createFakeAntigravityInstall({ version: '2.40.0', includeUnpacked: false });

  try {
    // First apply normally to create manifest, then wipe manifest while keeping markers in app.asar
    await applyPatch({
      appDir: fakeApp.rootDir,
      dataDir,
      dictDir,
      config,
      skipProcessCheck: true,
    });
    await fsp.rm(path.join(dataDir, 'state', 'manifest.json'), { force: true });

    const status = await getStatus({
      appDir: fakeApp.rootDir,
      dataDir,
      config,
      skipProcessCheck: true,
    });
    assert.equal(status.classification.status, 'MODIFIED_UNKNOWN');

    await assert.rejects(
      () =>
        applyPatch({
          appDir: fakeApp.rootDir,
          dataDir,
          dictDir,
          config,
          skipProcessCheck: true,
        }),
      /Refusing to patch/,
    );
  } finally {
    asar.uncacheAll();
    await fsp.rm(fakeApp.rootDir, { recursive: true, force: true });
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});
