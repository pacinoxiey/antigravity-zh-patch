import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertSafeRegex, compileDictionaries } from '../src/core/dict-compiler.mjs';
import { PROJECT_ROOT } from '../src/core/utils.mjs';

test('production dictionaries pass audit and compile cleanly', async () => {
  const compiled = await compileDictionaries(path.join(PROJECT_ROOT, 'dictionaries'));
  assert.ok(compiled.meta.exactCount > 50, 'should have substantial exact UI translations');
  assert.ok(compiled.meta.patternCount >= 5, 'should have dynamic pattern rules');
  assert.equal(compiled.exact['New Conversation'], '新建对话');
  assert.equal(compiled.exact['Model Selection'], '模型选择');
  assert.equal(compiled.meta.hash.length, 64);
});

test('assertSafeRegex rejects ReDoS nested quantifiers, unanchored patterns, and backreferences', () => {
  assert.throws(() => assertSafeRegex('^(a+)+$', 'redos-1'), /nested quantifier/i);
  assert.throws(() => assertSafeRegex('^(\\w+)*$', 'redos-2'), /nested quantifier/i);
  assert.throws(() => assertSafeRegex('Out of quota', 'unanchored'), /anchored/i);
  assert.throws(() => assertSafeRegex('^(\\w+)\\s+\\1$', 'backref'), /Backreferences/i);
  assert.ok(assertSafeRegex('^Step\\s+(\\d{1,4})\\s+of\\s+(\\d{1,4})$', 'safe-rule') instanceof RegExp);
});

test('compileDictionaries rejects duplicate keys and protected proper nouns', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-dict-test-'));
  try {
    await fsp.writeFile(
      path.join(tmpDir, 'a.json'),
      JSON.stringify({ Settings: '设置', 'Gemini 4 Hydrogen': '氢模型' }),
    );
    await fsp.writeFile(path.join(tmpDir, 'b.json'), JSON.stringify({ Settings: '偏好设置' }));
    await fsp.writeFile(path.join(tmpDir, 'patterns.json'), '[]');

    await assert.rejects(
      () => compileDictionaries(tmpDir),
      (err) => {
        assert.match(err.message, /PROTECTED_EXACT_KEYS/);
        assert.match(err.message, /Duplicate key "Settings"/);
        return true;
      },
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('compileDictionaries rejects pattern rule with failing sample expectation', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-dict-pat-'));
  try {
    await fsp.writeFile(path.join(tmpDir, 'ui.json'), JSON.stringify({ Save: '保存' }));
    await fsp.writeFile(
      path.join(tmpDir, 'patterns.json'),
      JSON.stringify([
        {
          id: 'bad-sample',
          prefix: 'Step',
          regex: '^Step\\s+(\\d+)$',
          template: '第 $1 步',
          sample: 'Step 3',
          expected: '第 99 步',
        },
      ]),
    );

    await assert.rejects(() => compileDictionaries(tmpDir), /expected "第 99 步"/);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
