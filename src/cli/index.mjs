#!/usr/bin/env node
import path from 'node:path';
import { compileDictionaries } from '../core/dict-compiler.mjs';
import { applyPatch, getStatus, restorePatch } from '../core/patcher.mjs';
import { probeInstallation } from '../core/probe.mjs';
import { loadConfig, PROJECT_ROOT } from '../core/utils.mjs';

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
  const flags = {
    appDir: process.env.AGY_APP_DIR || null,
    dataDir: process.env.AGY_ZH_DATA_DIR || PROJECT_ROOT,
    dictDir: path.join(PROJECT_ROOT, 'dictionaries'),
    dryRun: false,
    json: false,
  };

  for (let i = command === 'help' ? 0 : 1; i < args.length; i++) {
    const token = args[i];
    if (token === '--app-dir' && args[i + 1]) {
      flags.appDir = args[++i];
    } else if (token === '--data-dir' && args[i + 1]) {
      flags.dataDir = path.resolve(args[++i]);
    } else if (token === '--dict-dir' && args[i + 1]) {
      flags.dictDir = path.resolve(args[++i]);
    } else if (token === '--dry-run') {
      flags.dryRun = true;
    } else if (token === '--json') {
      flags.json = true;
    } else if (token === '-h' || token === '--help') {
      return { command: 'help', flags };
    }
  }
  return { command, flags };
}

function printHelp() {
  console.log(`antigravity-zh-patch — Security-first Chinese localization tool for Antigravity Desktop

Usage:
  node src/cli/index.mjs <command> [options]

Commands:
  inspect      Read-only Phase 0 safety probe (Electron Fuses, app.asar, preload entry)
  status       Compare current app.asar against manifest (CLEAN / PATCHED / UPGRADED_OVERWRITTEN)
  apply        Backup original app.asar and apply idempotent preload DOM localization
  restore      Verify backup SHA-256 and atomically restore official app.asar
  audit-dict   Validate dictionary JSON schemas, duplicates, and regex safety (anti-ReDoS)

Options:
  --app-dir <dir>    Explicit Antigravity installation directory
  --dry-run          Simulate apply without modifying files
  --json             Output structured JSON (for inspect / status)
  -h, --help         Show this help text

Emergency Kill Switch (Runtime):
  Set environment variable AGY_ZH_DISABLE=1 before launching Antigravity to bypass localization.`);
}

function printInspectReport(probe) {
  if (!probe.found) {
    console.log('[inspect] NOT FOUND');
    console.log(`  ${probe.message}`);
    return;
  }

  console.log('[inspect] Antigravity Installation Diagnostics (Read-Only)');
  console.log(`  Install Dir    : ${probe.installDir}`);
  console.log(`  Executable     : ${probe.exePath || '(not found)'}`);
  console.log(`  App Version    : ${probe.asar.appMeta.version} (${probe.asar.appMeta.name})`);
  console.log(`  ASAR Path      : ${probe.asar.asarPath}`);
  console.log(`  ASAR Size      : ${(probe.asar.sizeBytes / 1024 / 1024).toFixed(2)} MB (${probe.asar.entryCount} entries)`);
  console.log(`  ASAR SHA-256   : ${probe.asar.sha256}`);
  console.log(`  Unpacked Dir   : ${probe.asar.unpackedDirExists ? 'present (will be preserved untouched)' : 'none'}`);
  console.log(`  Preload Entry  : ${probe.asar.preload.entry || '(NOT FOUND)'} [${probe.asar.preload.matchedBy}]`);
  console.log(`  Patch Markers  : ${probe.asar.hasInjectionMarkers ? `present (${probe.asar.injectedHeaderComment || 'active'})` : 'none'}`);
  console.log(`  Fuses Checked  : ${probe.fuses.inspected ? 'yes' : `no (${probe.fuses.reason})`}`);
  if (probe.fuses.values) {
    for (const [k, v] of Object.entries(probe.fuses.values)) {
      console.log(`    - ${k}: ${v}`);
    }
  }
  console.log(
    `  Running Proc   : ${probe.processes.running.length > 0 ? probe.processes.running.map((p) => `${p.name} x${p.count}`).join(', ') : 'none'}`,
  );
  console.log(`  Can Patch      : ${probe.canSafelyPatch ? 'YES' : `NO (${probe.blockReasons.join(', ')})`}`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv);
  if (command === 'help') {
    printHelp();
    return;
  }

  const config = await loadConfig();

  if (command === 'audit-dict') {
    const compiled = await compileDictionaries(flags.dictDir);
    console.log('[audit-dict] OK');
    console.log(`  Exact entries : ${compiled.meta.exactCount}`);
    console.log(`  Pattern rules : ${compiled.meta.patternCount}`);
    console.log(`  Dict SHA-256  : ${compiled.meta.hash}`);
    return;
  }

  if (command === 'inspect') {
    const probe = await probeInstallation({ appDir: flags.appDir, config });
    if (flags.json) {
      console.log(JSON.stringify(probe, null, 2));
    } else {
      printInspectReport(probe);
    }
    if (!probe.found || probe.blockReasons.includes('ASAR_INTEGRITY_FUSE_ENABLED')) {
      process.exitCode = 2;
    }
    return;
  }

  if (command === 'status') {
    const status = await getStatus({
      appDir: flags.appDir,
      dataDir: flags.dataDir,
      config,
    });
    if (flags.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`[status] ${status.classification.status}`);
      console.log(`  Detail      : ${status.classification.detail}`);
      if (status.probe.found) {
        console.log(`  App Version : ${status.probe.asar.appMeta.version}`);
        console.log(`  Current SHA : ${status.probe.asar.sha256}`);
      }
      if (status.manifest) {
        console.log(`  Backup Path : ${status.manifest.backupPath}`);
      }
    }
    return;
  }

  if (command === 'apply') {
    const res = await applyPatch({
      appDir: flags.appDir,
      dataDir: flags.dataDir,
      dictDir: flags.dictDir,
      config,
      dryRun: flags.dryRun,
    });
    if (res.dryRun) {
      console.log('[apply --dry-run] Simulation succeeded (no files modified)');
      console.log(`  App Version   : ${res.appVersion}`);
      console.log(`  Preload Entry : ${res.preloadEntry}`);
      console.log(`  Status        : ${res.currentStatus}`);
      console.log(`  Exact / Pat   : ${res.dictMeta.exactCount} / ${res.dictMeta.patternCount}`);
      console.log(`  Preload Size  : ${res.originalPreloadBytes} -> ${res.patchedPreloadBytes} bytes`);
    } else {
      console.log('[apply] Localization patch applied successfully');
      console.log(`  App Version   : ${res.appVersion}`);
      console.log(`  Preload Entry : ${res.preloadEntry}`);
      console.log(`  Original SHA  : ${res.originalSha256}`);
      console.log(`  Patched SHA   : ${res.patchedSha256}`);
      console.log(`  Backup Stored : ${res.backupPath}`);
    }
    return;
  }

  if (command === 'restore') {
    const res = await restorePatch({
      appDir: flags.appDir,
      dataDir: flags.dataDir,
      config,
    });
    console.log('[restore] Official app.asar restored and verified');
    console.log(`  App Version   : ${res.version}`);
    console.log(`  Restored Path : ${res.restoredPath}`);
    console.log(`  Verified SHA  : ${res.originalSha256}`);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`[error] ${err.message}`);
  process.exit(1);
});
