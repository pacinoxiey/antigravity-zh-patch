/**
 * Security-first, zero-dependency DOM localization engine.
 * Designed to run cleanly inside Electron preload (contextIsolation + sandbox safe)
 * as well as in Node.js unit tests with a mock DOM.
 */

export function createTranslatorEngine(config) {
  const exactObj = config?.exact || {};
  const patternsObj = config?.patternsByBucket || {};
  const maxTextLength = Number(config?.maxTextLength) || 200;
  const allowedAttributes = Array.isArray(config?.allowedAttributes)
    ? config.allowedAttributes
    : ['aria-label', 'title', 'placeholder', 'data-placeholder'];
  const protectedSelectors = Array.isArray(config?.protectedSelectors)
    ? config.protectedSelectors
    : [
        'code',
        'pre',
        'input',
        'textarea',
        'select',
        'option',
        'script',
        'style',
        'noscript',
        'svg',
        'canvas',
        "[contenteditable='true']",
        "[contenteditable='']",
        '.monaco-editor',
        '.view-lines',
        '[data-markdown-root]',
        '.markdown-body',
        '.prose',
        '.xterm',
        '[data-agy-zh-ignore]',
      ];
  const protectedSelectorStr = protectedSelectors.join(',');
  const protectedTagNames = new Set([
    'CODE',
    'PRE',
    'INPUT',
    'TEXTAREA',
    'SELECT',
    'OPTION',
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'SVG',
    'CANVAS',
  ]);

  // Build O(1) exact lookup map
  const exactMap = new Map(Object.entries(exactObj));

  // Pre-compile pattern buckets
  const patternBuckets = new Map();
  for (const [bucketKey, rules] of Object.entries(patternsObj)) {
    if (!Array.isArray(rules)) continue;
    const compiled = [];
    for (const r of rules) {
      try {
        compiled.push({
          prefix: r.prefix || '',
          regex: new RegExp(r.regex),
          template: r.template,
          translateGroups: Boolean(r.translateGroups),
        });
      } catch {
        // Ignore malformed regex gracefully at runtime
      }
    }
    if (compiled.length > 0) {
      patternBuckets.set(bucketKey, compiled);
    }
  }

  const CJK_RE = /[\u4e00-\u9fff]/;
  const SKIP_LITERAL_RE =
    /^(?:https?:\/\/|file:\/\/|mailto:|[A-Za-z]:\\|\.{0,2}\/|[\d\s.,:%+\-/_()[\]{}]+$|[^\s@]+@[^\s@]+\.[^\s@]+$)/;

  const translatedTextNodes = new WeakMap();
  const translatedAttrs = new WeakMap();
  const missingCandidates = new Set();
  const collectMissing = Boolean(config?.collectMissing);

  function applyPatternBucket(bucket, trimmed) {
    if (!bucket) return undefined;
    for (let i = 0; i < bucket.length; i++) {
      const rule = bucket[i];
      if (rule.prefix && !trimmed.startsWith(rule.prefix)) continue;
      if (!rule.regex.test(trimmed)) continue;
      if (rule.translateGroups) {
        return trimmed.replace(rule.regex, (...args) => {
          const groups = args.slice(1, args.length - 2);
          return rule.template.replace(/\$(\d+)/g, (_, idxStr) => {
            const g = groups[Number(idxStr) - 1] ?? '';
            return exactMap.get(g) ?? g;
          });
        });
      }
      return trimmed.replace(rule.regex, rule.template);
    }
    return undefined;
  }

  /**
   * Translate a single raw string, preserving leading/trailing whitespace.
   * Returns null if unchanged or skipped.
   */
  function translateString(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return null;

    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > maxTextLength) return null;
    if (CJK_RE.test(trimmed)) return null;
    if (SKIP_LITERAL_RE.test(trimmed)) return null;

    let translated = exactMap.get(trimmed);

    if (translated === undefined) {
      const firstSpace = trimmed.search(/\s/);
      const firstWord = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
      translated = applyPatternBucket(patternBuckets.get(firstWord), trimmed);
      if (translated === undefined) {
        translated = applyPatternBucket(patternBuckets.get('*'), trimmed);
      }
    }

    if (translated === undefined || translated === trimmed) {
      if (collectMissing && trimmed.length <= 240 && /[A-Za-z]{2,}/.test(trimmed)) {
        missingCandidates.add(trimmed);
      }
      return null;
    }

    const startIdx = raw.indexOf(trimmed);
    const leading = raw.slice(0, startIdx);
    const trailing = raw.slice(startIdx + trimmed.length);
    return leading + translated + trailing;
  }

  function isElementProtected(el, cache) {
    if (!el || el.nodeType !== 1) return true;
    if (cache && cache.has(el)) return cache.get(el);

    let result = false;
    try {
      if (protectedTagNames.has(el.tagName)) {
        result = true;
      } else if (typeof el.closest === 'function' && protectedSelectorStr) {
        result = Boolean(el.closest(protectedSelectorStr));
      } else {
        // Fallback parent chain walk (useful for minimal mock DOMs)
        let cur = el;
        while (cur && cur.nodeType === 1) {
          if (protectedTagNames.has(cur.tagName)) {
            result = true;
            break;
          }
          if (typeof cur.matches === 'function' && cur.matches(protectedSelectorStr)) {
            result = true;
            break;
          }
          cur = cur.parentElement;
        }
      }
    } catch {
      result = true; // Fail closed: protect node on unexpected DOM error
    }

    if (cache) cache.set(el, result);
    return result;
  }

  function processTextNode(textNode, protectCache) {
    try {
      const parent = textNode.parentElement;
      if (!parent || isElementProtected(parent, protectCache)) return false;

      const currentVal = textNode.nodeValue;
      const prev = translatedTextNodes.get(textNode);
      if (prev && prev.translated === currentVal) return false;

      const nextVal = translateString(currentVal);
      if (nextVal !== null && nextVal !== currentVal) {
        textNode.nodeValue = nextVal;
        translatedTextNodes.set(textNode, { raw: currentVal, translated: nextVal });
        return true;
      }
    } catch {
      // Never crash host UI
    }
    return false;
  }

  function isElementProtectedForAttributes(el, cache) {
    if (!el || el.nodeType !== 1) return true;
    // Allow translating placeholder/aria-label/title on input controls themselves,
    // unless an ancestor is a protected code/markdown/terminal container.
    if (
      el.tagName === 'INPUT' ||
      el.tagName === 'TEXTAREA' ||
      el.getAttribute?.('contenteditable') === 'true' ||
      el.getAttribute?.('contenteditable') === ''
    ) {
      return el.parentElement ? isElementProtected(el.parentElement, cache) : false;
    }
    return isElementProtected(el, cache);
  }

  function processElementAttributes(el, protectCache) {
    let changed = false;
    try {
      if (!el || el.nodeType !== 1 || isElementProtectedForAttributes(el, protectCache)) {
        return false;
      }
      if (typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') {
        return false;
      }

      let attrCache = translatedAttrs.get(el);
      for (let i = 0; i < allowedAttributes.length; i++) {
        const attrName = allowedAttributes[i];
        const currentVal = el.getAttribute(attrName);
        if (!currentVal) continue;
        if (attrCache && attrCache.get(attrName) === currentVal) continue;

        const nextVal = translateString(currentVal);
        if (nextVal !== null && nextVal !== currentVal) {
          el.setAttribute(attrName, nextVal);
          if (!attrCache) {
            attrCache = new Map();
            translatedAttrs.set(el, attrCache);
          }
          attrCache.set(attrName, nextVal);
          changed = true;
        }
      }
    } catch {
      // Never crash host UI
    }
    return changed;
  }

  function translateSubtree(root, protectCache = new WeakMap()) {
    if (!root) return 0;
    let count = 0;
    try {
      if (root.nodeType === 3) {
        return processTextNode(root, protectCache) ? 1 : 0;
      }
      if (root.nodeType === 1) {
        if (processElementAttributes(root, protectCache)) count++;
        if (isElementProtected(root, protectCache)) return count;
      }

      const stack = [];
      const children = root.childNodes;
      if (children && children.length) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i]);
        }
      }

      while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (node.nodeType === 3) {
          if (processTextNode(node, protectCache)) count++;
        } else if (node.nodeType === 1) {
          if (processElementAttributes(node, protectCache)) count++;
          if (isElementProtected(node, protectCache)) continue;
          const nextChildren = node.childNodes;
          if (nextChildren && nextChildren.length) {
            for (let i = nextChildren.length - 1; i >= 0; i--) {
              stack.push(nextChildren[i]);
            }
          }
        }
      }
    } catch {
      // Fail silently
    }
    return count;
  }

  /**
   * Attach to a browser/Electron window safely with kill-switch, idempotency guard,
   * and frame-batched MutationObserver.
   */
  function attachToWindow(win) {
    if (!win) return { attached: false, reason: 'NO_WINDOW' };

    try {
      const env = typeof process !== 'undefined' && process && process.env ? process.env : null;
      if (env && env.AGY_ZH_DISABLE === '1') {
        return { attached: false, reason: 'DISABLED_BY_ENV' };
      }
      if (win.localStorage && win.localStorage.getItem('__AGY_ZH_DISABLE__') === '1') {
        return { attached: false, reason: 'DISABLED_BY_STORAGE' };
      }
    } catch {
      // Ignore storage/env read errors under strict sandboxes
    }

    if (win.__AGY_ZH_ACTIVE__) {
      return { attached: false, reason: 'ALREADY_ATTACHED' };
    }
    win.__AGY_ZH_ACTIVE__ = true;

    const pendingNodes = new Set();
    let flushScheduled = false;
    let observer = null;

    const scheduleFlush = (fn) => {
      if (typeof win.requestAnimationFrame === 'function') {
        win.requestAnimationFrame(fn);
      } else if (typeof queueMicrotask === 'function') {
        queueMicrotask(fn);
      } else {
        setTimeout(fn, 0);
      }
    };

    const flush = () => {
      flushScheduled = false;
      if (pendingNodes.size === 0) return;

      const batch = Array.from(pendingNodes);
      pendingNodes.clear();

      const protectCache = new WeakMap();
      for (let i = 0; i < batch.length; i++) {
        translateSubtree(batch[i], protectCache);
      }
    };

    const enqueue = (node) => {
      if (!node) return;
      pendingNodes.add(node);
      if (!flushScheduled) {
        flushScheduled = true;
        scheduleFlush(flush);
      }
    };

    const startObserving = () => {
      try {
        const doc = win.document;
        if (!doc || !doc.body) return;
        translateSubtree(doc.body);

        if (typeof win.MutationObserver === 'function') {
          observer = new win.MutationObserver((mutations) => {
            for (let i = 0; i < mutations.length; i++) {
              const m = mutations[i];
              if (m.type === 'characterData') {
                enqueue(m.target);
              } else if (m.type === 'attributes') {
                enqueue(m.target);
              } else if (m.type === 'childList' && m.addedNodes) {
                for (let j = 0; j < m.addedNodes.length; j++) {
                  enqueue(m.addedNodes[j]);
                }
              }
            }
          });
          observer.observe(doc.body, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: allowedAttributes,
          });
        }
      } catch {
        // Never disrupt host startup
      }
    };

    function exportMissingAsJson() {
      const sorted = Array.from(missingCandidates).sort();
      const obj = {};
      for (let i = 0; i < sorted.length; i++) {
        obj[sorted[i]] = '';
      }
      return JSON.stringify(obj, null, 2);
    }

    function showBriefToast(message) {
      try {
        const doc = win.document;
        if (!doc || !doc.body || typeof doc.createElement !== 'function') return;
        const toast = doc.createElement('div');
        toast.setAttribute('data-agy-zh-ignore', '1');
        toast.textContent = message;
        if (toast.style) {
          toast.style.cssText =
            'position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:8px 14px;border-radius:8px;background:#111827;color:#fff;font-size:12px;box-shadow:0 4px 16px rgba(0,0,0,0.28);pointer-events:none;';
        }
        doc.body.appendChild(toast);
        setTimeout(() => {
          try {
            if (toast.parentElement) toast.parentElement.removeChild(toast);
          } catch {}
        }, 2400);
      } catch {}
    }

    let keydownHandler = null;
    if (collectMissing) {
      try {
        win.__AGY_ZH_EXPORT_MISSING__ = () => Array.from(missingCandidates).sort();
        win.__AGY_ZH_EXPORT_MISSING_JSON__ = exportMissingAsJson;
        if (typeof win.addEventListener === 'function') {
          keydownHandler = (ev) => {
            if (!ev || !ev.ctrlKey || !ev.altKey || !ev.shiftKey) return;
            const key = String(ev.key || '').toLowerCase();
            if (key !== 'c') return;
            const jsonText = exportMissingAsJson();
            const count = missingCandidates.size;
            if (win.navigator && win.navigator.clipboard && typeof win.navigator.clipboard.writeText === 'function') {
              Promise.resolve(win.navigator.clipboard.writeText(jsonText))
                .then(() => showBriefToast(`[agy-zh] 已复制 ${count} 条未译 UI 文案到剪贴板`))
                .catch(() => showBriefToast(`[agy-zh] 剪贴板写入失败，共采集 ${count} 条`));
            }
          };
          win.addEventListener('keydown', keydownHandler, true);
        }
      } catch {
        // Ignore if window is frozen
      }
    }

    const doc = win.document;
    if (doc && (doc.readyState === 'loading' || !doc.body)) {
      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener('DOMContentLoaded', startObserving, { once: true });
      } else if (typeof win.addEventListener === 'function') {
        win.addEventListener('DOMContentLoaded', startObserving, { once: true });
      }
      if (typeof win.addEventListener === 'function') {
        win.addEventListener('load', () => {
          if (!observer) startObserving();
        }, { once: true });
      }
    } else {
      startObserving();
    }

    return {
      attached: true,
      disconnect: () => {
        try {
          if (observer) observer.disconnect();
          if (keydownHandler && typeof win.removeEventListener === 'function') {
            win.removeEventListener('keydown', keydownHandler, true);
          }
          win.__AGY_ZH_ACTIVE__ = false;
        } catch {
          // Ignore
        }
      },
    };
  }

  return {
    translateString,
    translateSubtree,
    attachToWindow,
    getMissingCandidates: () => Array.from(missingCandidates).sort(),
  };
}
