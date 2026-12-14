import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '../..');

export function expandWindowsEnv(inputPath) {
  if (typeof inputPath !== 'string') return '';
  return inputPath.replace(/%([^%]+)%/g, (_, varName) => process.env[varName] || '');
}

export function normalizeAsarPath(entryPath) {
  return String(entryPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

export function toPlatformAsarPath(entryPath) {
  return normalizeAsarPath(entryPath).split('/').join(path.sep);
}

export async function fileExists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function loadConfig(configPath = path.join(PROJECT_ROOT, 'config/patch.config.json')) {
  const raw = await fsp.readFile(configPath, 'utf8');
  return JSON.parse(raw);
}

export async function loadPatchPackageMeta() {
  const raw = await fsp.readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8');
  return JSON.parse(raw);
}
