#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileDictionaries } from '../core/dict-compiler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDictDir = path.resolve(__dirname, '../../dictionaries');

async function main() {
  const dictDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultDictDir;
  const compiled = await compileDictionaries(dictDir);
  console.log('[dict-audit] OK');
  console.log(`  Files scanned : ${compiled.meta.files.join(', ')}`);
  console.log(`  Exact entries : ${compiled.meta.exactCount}`);
  console.log(`  Pattern rules : ${compiled.meta.patternCount}`);
  console.log(`  SHA-256       : ${compiled.meta.hash.slice(0, 16)}...`);
}

main().catch((err) => {
  console.error('[dict-audit] FAILED');
  console.error(err.message);
  process.exit(1);
});
