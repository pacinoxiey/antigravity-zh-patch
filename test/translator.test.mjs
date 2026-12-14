import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { compileDictionaries } from '../src/core/dict-compiler.mjs';
import { PROJECT_ROOT } from '../src/core/utils.mjs';
import { createTranslatorEngine } from '../src/runtime/translator.mjs';

class MockTextNode {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.parentElement = null;
  }
}

class MockElement {
  constructor(tagName, { classes = [], attrs = {} } = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.classes = new Set(classes);
    this.attrs = new Map(Object.entries(attrs));
    this.childNodes = [];
    this.parentElement = null;
  }

  appendChild(child) {
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }

  matchesSingleSelector(sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('.')) return this.classes.has(s.slice(1));
    const attrEq = s.match(/^\[([^=\]]+)=['"]([^'"]*)['"]\]$/);
    if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
    const attrPresence = s.match(/^\[([^=\]]+)\]$/);
    if (attrPresence) return this.attrs.has(attrPresence[1]);
    return this.tagName === s.toUpperCase();
  }

  closest(selectorList) {
    const selectors = selectorList.split(',');
    let cur = this;
    while (cur && cur.nodeType === 1) {
      for (const sel of selectors) {
        if (cur.matchesSingleSelector(sel)) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }
}

test('translator translates UI leaf nodes and whitelisted attributes while protecting sensitive regions', async () => {
  const compiled = await compileDictionaries(path.join(PROJECT_ROOT, 'dictionaries'));
  const engine = createTranslatorEngine({
    exact: compiled.exact,
    patternsByBucket: compiled.patternsByBucket,
    collectMissing: true,
  });

  const body = new MockElement('body');

  // Normal UI button with surrounding whitespace and aria-label
  const btn = new MockElement('button', {
    attrs: { 'aria-label': 'Settings', 'data-testid': 'Settings' },
  });
  const btnText = new MockTextNode('  New Conversation  ');
  btn.appendChild(btnText);
  body.appendChild(btn);

  // Dynamic quota label
  const quotaBadge = new MockElement('span');
  const quotaText = new MockTextNode('Out of quota · resets in 2h 15m');
  quotaBadge.appendChild(quotaText);
  body.appendChild(quotaBadge);

  // Protected regions: Monaco editor, AI Markdown, <code>, <textarea>, terminal
  const monaco = new MockElement('div', { classes: ['monaco-editor'] });
  const monacoSpan = new MockElement('span');
  const monacoText = new MockTextNode('New Conversation');
  monacoSpan.appendChild(monacoText);
  monaco.appendChild(monacoSpan);
  body.appendChild(monaco);

  const md = new MockElement('div', { attrs: { 'data-markdown-root': '' } });
  const mdP = new MockElement('p');
  const mdText = new MockTextNode('Settings');
  mdP.appendChild(mdText);
  md.appendChild(mdP);
  body.appendChild(md);

  const codeEl = new MockElement('code');
  const codeText = new MockTextNode('Cancel');
  codeEl.appendChild(codeText);
  body.appendChild(codeEl);

  const pathEl = new MockElement('span');
  const pathText = new MockTextNode('C:\\Users\\demo\\Settings');
  pathEl.appendChild(pathText);
  body.appendChild(pathEl);

  const unknownUi = new MockElement('span');
  const unknownText = new MockTextNode('Brand New Feature Toggle');
  unknownUi.appendChild(unknownText);
  body.appendChild(unknownUi);

  // Textarea placeholder should translate while user text inside stays strictly immune
  const composer = new MockElement('textarea', {
    attrs: { placeholder: 'Ask anything, @ to mention, / for actions' },
  });
  const composerUserText = new MockTextNode('Settings');
  composer.appendChild(composerUserText);
  body.appendChild(composer);

  const changedFirst = engine.translateSubtree(body);
  assert.ok(changedFirst >= 4);

  // Verified translations
  assert.equal(btnText.nodeValue, '  新建对话  ');
  assert.equal(btn.getAttribute('aria-label'), '设置');
  assert.equal(btn.getAttribute('data-testid'), 'Settings', 'non-whitelisted attr untouched');
  assert.equal(quotaText.nodeValue, '配额已用尽 · 2h 15m 后重置');
  assert.equal(
    composer.getAttribute('placeholder'),
    '输入任何问题，@ 引用上下文，/ 调用快捷指令',
  );

  // Verified physical immunity
  assert.equal(composerUserText.nodeValue, 'Settings');
  assert.equal(monacoText.nodeValue, 'New Conversation');
  assert.equal(mdText.nodeValue, 'Settings');
  assert.equal(codeText.nodeValue, 'Cancel');
  assert.equal(pathText.nodeValue, 'C:\\Users\\demo\\Settings');

  // Verified graceful fallback & optional local missing collector
  assert.equal(unknownText.nodeValue, 'Brand New Feature Toggle');
  assert.ok(engine.getMissingCandidates().includes('Brand New Feature Toggle'));

  // Verified strict idempotency on repeated pass
  const changedSecond = engine.translateSubtree(body);
  assert.equal(changedSecond, 0);

  // Verified wildcard patterns and translateGroups dynamic rules
  assert.equal(engine.translateString('11m ago'), '11 分钟前');
  assert.equal(engine.translateString('20 files changed'), '已变更 20 个文件');
  assert.equal(engine.translateString('6/6 steps. Show plan'), '6/6 步 · 查看计划');
  assert.equal(engine.translateString('Fola, voice 1 of 9'), 'Fola（语音 1 / 9）');
  assert.equal(
    engine.translateString('Add shortcut for New Conversation'),
    '为「新建对话」添加快捷键',
  );
  assert.equal(
    engine.translateString('Remove shortcut Ctrl+B for Toggle Sidebar'),
    '移除「切换侧边栏」的快捷键 Ctrl+B',
  );
  assert.equal(
    engine.translateString('Agent permissions preset selector, current: Request Review'),
    '智能体权限预设，当前：请求审查',
  );
});

test('kill switch disables attachment via AGY_ZH_DISABLE env or localStorage', () => {
  const engine = createTranslatorEngine({ exact: { Settings: '设置' } });
  const body = new MockElement('body');
  const label = new MockElement('span');
  const text = new MockTextNode('Settings');
  label.appendChild(text);
  body.appendChild(label);

  // Test env kill switch
  const prev = process.env.AGY_ZH_DISABLE;
  process.env.AGY_ZH_DISABLE = '1';
  try {
    const resEnv = engine.attachToWindow({ document: { body, readyState: 'complete' } });
    assert.equal(resEnv.attached, false);
    assert.equal(resEnv.reason, 'DISABLED_BY_ENV');
    assert.equal(text.nodeValue, 'Settings');
  } finally {
    if (prev === undefined) delete process.env.AGY_ZH_DISABLE;
    else process.env.AGY_ZH_DISABLE = prev;
  }

  // Test localStorage kill switch
  const resStorage = engine.attachToWindow({
    document: { body, readyState: 'complete' },
    localStorage: {
      getItem: (k) => (k === '__AGY_ZH_DISABLE__' ? '1' : null),
    },
  });
  assert.equal(resStorage.attached, false);
  assert.equal(resStorage.reason, 'DISABLED_BY_STORAGE');
  assert.equal(text.nodeValue, 'Settings');
});

test('collector hotkey Ctrl+Alt+Shift+C copies untranslated UI JSON to clipboard', async () => {
  const engine = createTranslatorEngine({
    exact: { Settings: '设置' },
    collectMissing: true,
  });

  const body = new MockElement('body');
  const el = new MockElement('span');
  el.appendChild(new MockTextNode('Untranslated Panel Title'));
  body.appendChild(el);

  let copiedText = null;
  let registeredKeydown = null;
  const mockWin = {
    document: { body, readyState: 'complete' },
    localStorage: { getItem: () => null },
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copiedText = text;
        },
      },
    },
    addEventListener: (event, fn) => {
      if (event === 'keydown') registeredKeydown = fn;
    },
    removeEventListener: () => {},
  };

  const handle = engine.attachToWindow(mockWin);
  assert.equal(handle.attached, true);
  assert.equal(typeof registeredKeydown, 'function');

  registeredKeydown({ ctrlKey: true, altKey: true, shiftKey: true, key: 'C' });
  await new Promise((r) => setTimeout(r, 10));

  const parsed = JSON.parse(copiedText);
  assert.deepEqual(parsed, { 'Untranslated Panel Title': '' });
  handle.disconnect();
});
