import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRANSLATOR_SOURCE_PATH = path.join(__dirname, 'translator.mjs');

/**
 * Build a zero-dependency, CSP-safe self-contained IIFE wrapped in idempotent markers
 * suitable for appending to an Electron preload script.
 */
export async function buildInjectionSnippet({ compiledDict, runtimeConfig, markers, patchVersion }) {
  const rawSource = await fs.readFile(TRANSLATOR_SOURCE_PATH, 'utf8');
  // Strip ESM export keyword so the function embeds cleanly inside a plain IIFE
  const inlineFnSource = rawSource.replace(/^export\s+function\s+createTranslatorEngine/m, 'function createTranslatorEngine');

  const payload = {
    exact: compiledDict.exact,
    patternsByBucket: compiledDict.patternsByBucket,
    maxTextLength: runtimeConfig.maxTextLength,
    allowedAttributes: runtimeConfig.allowedAttributes,
    protectedSelectors: runtimeConfig.protectedSelectors,
  };

  // Safe JSON serialization preventing premature </script> or line-separator syntax breaks
  const serializedPayload = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  return [
    '',
    markers.begin,
    `// antigravity-zh-patch v${patchVersion} | dict:${compiledDict.meta.hash.slice(0, 12)}`,
    ';(function () {',
    '  "use strict";',
    '  try {',
    '    if (typeof window === "undefined") return;',
    '    var collectMissing = false;',
    '    try {',
    '      var hasEnvCollect = typeof process !== "undefined" && process && process.env && process.env.AGY_ZH_COLLECT === "1";',
    '      var hasStorageCollect = !!(window.localStorage && window.localStorage.getItem("__AGY_ZH_COLLECT__") === "1");',
    '      collectMissing = !!(hasEnvCollect || hasStorageCollect);',
    '    } catch (_) {}',
    inlineFnSource,
    `    var cfg = ${serializedPayload};`,
    '    cfg.collectMissing = collectMissing;',
    '    var engine = createTranslatorEngine(cfg);',
    '    engine.attachToWindow(window);',
    '  } catch (_) {',
    '    // Fail silently: never interfere with host application startup',
    '  }',
    '})();',
    markers.end,
    '',
  ].join('\n');
}
