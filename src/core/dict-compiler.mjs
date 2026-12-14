import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Terms that should never be overwritten by exact UI translation entries
 * to avoid breaking technical readability or brand/model names.
 */
export const PROTECTED_EXACT_KEYS = new Set([
  'Antigravity',
  'Gemini',
  'Gemini 4 Carbon',
  'Gemini 4 Neon',
  'Gemini 4 Hydrogen',
  'Gemini 4 Argon',
  'MCP',
  'Git',
  'Node.js',
  'JSON',
  'Markdown',
]);

/**
 * Heuristic check to reject common ReDoS-prone regex patterns at build time.
 * Blocks nested quantifiers, backreferences, and unbounded greedy dot-star inside groups.
 */
export function assertSafeRegex(patternStr, ruleId) {
  if (typeof patternStr !== 'string' || patternStr.length === 0 || patternStr.length > 240) {
    throw new Error(`[${ruleId}] Regex must be a non-empty string up to 240 chars.`);
  }

  // Must be anchored to avoid costly substring backtracking
  if (!patternStr.startsWith('^') || !patternStr.endsWith('$')) {
    throw new Error(`[${ruleId}] Pattern regex must be anchored with ^ and $.`);
  }

  // Reject nested quantifiers like (a+)+, (.*)+, (\w+)*, ([a-z]+){2,}
  const nestedQuantifier = /\([^)]*[+*][^)]*\)\s*[+*{]/;
  if (nestedQuantifier.test(patternStr)) {
    throw new Error(`[${ruleId}] Unsafe nested quantifier detected in regex: ${patternStr}`);
  }

  // Reject backreferences like \1
  if (/\\[1-9]/.test(patternStr)) {
    throw new Error(`[${ruleId}] Backreferences are forbidden in pattern regex: ${patternStr}`);
  }

  // Validate syntax
  return new RegExp(patternStr);
}

/**
 * Load, audit, and compile all dictionaries from a directory.
 */
export async function compileDictionaries(dictDir) {
  const entries = await fs.readdir(dictDir, { withFileTypes: true });
  const jsonFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort();

  const errors = [];
  const exact = Object.create(null);
  const keyOrigin = new Map();
  let patternRules = [];

  for (const filename of jsonFiles) {
    const fullPath = path.join(dictDir, filename);
    let parsed;
    try {
      const raw = await fs.readFile(fullPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch (err) {
      errors.push(`${filename}: Invalid JSON (${err.message})`);
      continue;
    }

    if (filename === 'patterns.json') {
      if (!Array.isArray(parsed)) {
        errors.push('patterns.json: Root value must be an array.');
        continue;
      }
      patternRules = parsed;
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`${filename}: Root value must be a plain key-value object.`);
      continue;
    }

    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k !== 'string' || k.trim().length === 0) {
        errors.push(`${filename}: Empty dictionary key detected.`);
        continue;
      }
      if (k !== k.trim()) {
        errors.push(`${filename}: Key "${k}" has leading/trailing whitespace.`);
        continue;
      }
      if (typeof v !== 'string' || v.trim().length === 0) {
        errors.push(`${filename}: Value for key "${k}" must be a non-empty string.`);
        continue;
      }
      if (PROTECTED_EXACT_KEYS.has(k)) {
        errors.push(`${filename}: Key "${k}" is in PROTECTED_EXACT_KEYS and must not be translated.`);
        continue;
      }
      if (keyOrigin.has(k)) {
        errors.push(
          `${filename}: Duplicate key "${k}" (already defined in ${keyOrigin.get(k)}).`,
        );
        continue;
      }
      keyOrigin.set(k, filename);
      exact[k] = v;
    }
  }

  // Validate pattern rules
  const seenPatternIds = new Set();
  const compiledPatterns = [];

  for (const rule of patternRules) {
    const id = rule?.id || '<unnamed>';
    if (typeof rule?.id !== 'string' || !rule.id.trim()) {
      errors.push(`patterns.json: Missing valid string "id" in rule.`);
      continue;
    }
    if (seenPatternIds.has(rule.id)) {
      errors.push(`patterns.json: Duplicate pattern id "${rule.id}".`);
      continue;
    }
    seenPatternIds.add(rule.id);

    if (typeof rule.prefix !== 'string') {
      errors.push(`patterns.json [${id}]: Missing string "prefix" (use "" for wildcard bucket).`);
      continue;
    }
    if (typeof rule.template !== 'string' || !rule.template.trim()) {
      errors.push(`patterns.json [${id}]: Missing non-empty "template".`);
      continue;
    }
    if (typeof rule.sample !== 'string' || typeof rule.expected !== 'string') {
      errors.push(`patterns.json [${id}]: Both "sample" and "expected" test cases are required.`);
      continue;
    }
    if (rule.prefix.length > 0 && !rule.sample.startsWith(rule.prefix)) {
      errors.push(
        `patterns.json [${id}]: Sample "${rule.sample}" does not start with prefix "${rule.prefix}".`,
      );
      continue;
    }

    let re;
    try {
      re = assertSafeRegex(rule.regex, id);
    } catch (err) {
      errors.push(err.message);
      continue;
    }

    if (!re.test(rule.sample)) {
      errors.push(`patterns.json [${id}]: Regex did not match sample "${rule.sample}".`);
      continue;
    }

    const actual = rule.translateGroups
      ? rule.sample.replace(re, (...args) => {
          const groups = args.slice(1, args.length - 2);
          return rule.template.replace(/\$(\d+)/g, (_, idxStr) => {
            const g = groups[Number(idxStr) - 1] ?? '';
            return exact[g] ?? g;
          });
        })
      : rule.sample.replace(re, rule.template);
    if (actual !== rule.expected) {
      errors.push(
        `patterns.json [${id}]: Sample produced "${actual}", expected "${rule.expected}".`,
      );
      continue;
    }

    compiledPatterns.push({
      id: rule.id,
      prefix: rule.prefix,
      regex: rule.regex,
      template: rule.template,
      translateGroups: Boolean(rule.translateGroups),
    });
  }

  if (errors.length > 0) {
    const err = new Error(`Dictionary audit failed with ${errors.length} error(s):\n- ${errors.join('\n- ')}`);
    err.auditErrors = errors;
    throw err;
  }

  // Group patterns by first word (lowercase) for O(1) bucket lookup at runtime,
  // or '*' when prefix is empty (numeric/variable-leading templates).
  const patternsByBucket = Object.create(null);
  for (const p of compiledPatterns) {
    const firstWord = p.prefix.length > 0 ? p.prefix.split(/\s+/)[0].toLowerCase() : '*';
    if (!patternsByBucket[firstWord]) {
      patternsByBucket[firstWord] = [];
    }
    const entry = {
      prefix: p.prefix,
      regex: p.regex,
      template: p.template,
    };
    if (p.translateGroups) entry.translateGroups = true;
    patternsByBucket[firstWord].push(entry);
  }

  const canonical = JSON.stringify({ exact, patternsByBucket });
  const hash = crypto.createHash('sha256').update(canonical).digest('hex');

  return {
    exact,
    patternsByBucket,
    meta: {
      exactCount: Object.keys(exact).length,
      patternCount: compiledPatterns.length,
      files: jsonFiles,
      hash,
    },
  };
}
