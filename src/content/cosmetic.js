// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock cosmetic filtering (isolated world, document_start, all frames).
// 1. Asks the background to inject host-specific CSS and "highly generic" CSS.
// 2. Lazy generic hiding: reports class/id names seen in the DOM; the background
//    injects only the generic selectors keyed on those names.
// 3. Procedural filters (:has-text, :upward, :xpath, :remove() ...) run here.
(() => {
  if (window.__hushblockCosmetic) return;
  window.__hushblockCosmetic = true;

  chrome.runtime.sendMessage({ type: 'cosmetic-init' }).then(res => {
    if (!res) return;
    if (res.generic) startGeneric();
    if (res.procedural && res.procedural.length) startProcedural(res.procedural);
  }).catch(() => {});

  // -------------------------------------------------------------------------- generic

  function startGeneric() {
    const seen = new Set();
    let queue = [], timer = 0;
    const add = t => { if (!seen.has(t)) { seen.add(t); queue.push(t); } };
    const scanEl = el => {
      if (el.id) add('#' + el.id);
      if (el.classList) for (const c of el.classList) add('.' + c);
    };
    const scan = root => {
      if (root.nodeType !== 1) return;
      scanEl(root);
      for (const el of root.querySelectorAll('[id],[class]')) scanEl(el);
    };
    const flush = () => {
      timer = 0;
      if (!queue.length) return;
      const keys = queue; queue = [];
      chrome.runtime.sendMessage({ type: 'cosmetic-generic', keys }).catch(() => {});
    };
    const schedule = () => { if (!timer && queue.length) timer = setTimeout(flush, 50); };
    const start = () => {
      scan(document.documentElement);
      schedule();
      new MutationObserver(muts => {
        for (const m of muts) {
          if (m.type === 'attributes') scanEl(m.target);
          else for (const n of m.addedNodes) scan(n);
        }
        schedule();
      }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['id', 'class'] });
    };
    if (document.documentElement) start();
    else document.addEventListener('readystatechange', start, { once: true });
  }

  // -------------------------------------------------------------------------- procedural

  const OPS = new Set(['has-text', '-abp-contains', 'upward', 'nth-ancestor', 'xpath', 'matches-css',
    'matches-css-before', 'matches-css-after', 'matches-attr', 'matches-path', 'matches-media',
    'matches-prop', 'min-text-length', 'watch-attr', 'others', 'shadow', 'remove', 'remove-attr',
    'remove-class', 'if', 'if-not', '-abp-has', 'style', 'has']);

  function toRegex(s, flags) {
    s = s.trim();
    if (/^".*"$/.test(s) || /^'.*'$/.test(s)) s = s.slice(1, -1);
    const m = /^\/(.+)\/([gimsu]*)$/.exec(s);
    if (m) { try { return new RegExp(m[1], flags ?? m[2]); } catch { return /(?!)/; } }
    return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  }

  // Split "div.x:has-text(ad) > span:remove()" into css/op steps.
  function parse(sel) {
    const steps = [];
    let i = 0, cssStart = 0, bracket = 0, paren = 0;
    while (i < sel.length) {
      const c = sel[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '[') bracket++;
      else if (c === ']') bracket--;
      else if (c === '(') paren++;
      else if (c === ')') paren--;
      else if (c === ':' && bracket === 0 && paren === 0) {
        const m = /^:([-\w]+)\(/.exec(sel.slice(i));
        // ":has(" is native CSS unless it contains procedural ops.
        if (m && OPS.has(m[1])) {
          let j = i + m[0].length, d = 1;
          for (; j < sel.length; j++) {
            if (sel[j] === '\\') { j++; continue; }
            if (sel[j] === '(') d++;
            else if (sel[j] === ')' && --d === 0) break;
          }
          const arg = sel.slice(i + m[0].length, j);
          if (m[1] === 'has' && !/:(?:has-text|-abp-contains|upward|xpath|matches-|min-text-length|if)/.test(arg)) { i = j + 1; continue; }
          const css = sel.slice(cssStart, i);
          if (css.trim()) steps.push({ css });
          steps.push({ op: m[1] === 'has' ? 'if' : m[1], arg });
          i = j + 1; cssStart = i; continue;
        }
      }
      i++;
    }
    const tail = sel.slice(cssStart);
    if (tail.trim()) steps.push({ css: tail });
    let action = { type: 'hide' };
    const last = steps[steps.length - 1];
    if (last && ['remove', 'remove-attr', 'remove-class', 'style'].includes(last.op)) { steps.pop(); action = { type: last.op, arg: last.arg }; }
    return { steps, action };
  }

  function query(root, css) {
    try {
      const t = css.trim();
      if (root !== document && /^[>+~]/.test(t)) {
        if (t[0] === '>') return [...root.querySelectorAll(':scope ' + t)];
        const parent = root.parentElement;
        if (!parent) return [];
        const sibs = [...parent.querySelectorAll(':scope > ' + t.slice(1).trim())];
        return t[0] === '+' ? sibs.filter(s => s.previousElementSibling === root)
          : sibs.filter(s => root.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING);
      }
      return [...root.querySelectorAll(t)];
    } catch { return []; }
  }

  function run(steps, root) {
    let nodes = null;
    for (const s of steps) {
      if (s.css !== undefined) {
        if (nodes === null) { nodes = query(root, s.css); continue; }
        const css = s.css;
        if (/^\s/.test(css) || /^[>+~]/.test(css.trim())) {
          const out = new Set();
          for (const n of nodes) for (const e of query(n, /^\s+[^>+~]/.test(css) ? css.trim() : css)) out.add(e);
          nodes = [...out];
        } else {
          nodes = nodes.filter(n => { try { return n.matches(css) || n.matches('*' + css); } catch { return false; } });
        }
        continue;
      }
      if (nodes === null) nodes = s.op === 'xpath' || s.op === 'matches-path' || s.op === 'matches-media' ? [root] : query(root, '*');
      nodes = applyOp(s, nodes);
      if (!nodes.length) return nodes;
    }
    return nodes || [];
  }

  const subCache = new Map();
  function applyOp({ op, arg }, nodes) {
    switch (op) {
      case 'has-text': case '-abp-contains': { const re = toRegex(arg); return nodes.filter(n => re.test(n.textContent)); }
      case 'min-text-length': { const n0 = parseInt(arg, 10) || 0; return nodes.filter(n => n.textContent.length >= n0); }
      case 'upward': case 'nth-ancestor': {
        const out = new Set();
        for (let n of nodes) {
          if (/^\d+$/.test(arg.trim())) { let k = parseInt(arg, 10); while (n && k-- > 0) n = n.parentElement; }
          else { try { n = n.parentElement && n.parentElement.closest(arg); } catch { n = null; } }
          if (n && n !== document.documentElement && n !== document.body) out.add(n);
        }
        return [...out];
      }
      case 'matches-path': {
        const re = toRegex(arg);
        return re.test(location.pathname + location.search) ? nodes : [];
      }
      case 'matches-media': return matchMedia(arg).matches ? nodes : [];
      case 'matches-css': case 'matches-css-before': case 'matches-css-after': {
        const pos = arg.indexOf(':');
        if (pos === -1) return [];
        const prop = arg.slice(0, pos).trim(), re = toRegex(arg.slice(pos + 1));
        const pseudo = op.endsWith('before') ? '::before' : op.endsWith('after') ? '::after' : null;
        return nodes.filter(n => re.test(getComputedStyle(n, pseudo).getPropertyValue(prop)));
      }
      case 'matches-attr': {
        const m = /^\s*("?)(.+?)\1(?:\s*=\s*("?)(.*?)\3)?\s*$/.exec(arg);
        if (!m) return [];
        const reName = toRegex(m[2]), reVal = m[4] !== undefined ? toRegex(m[4]) : null;
        return nodes.filter(n => [...n.attributes].some(a => reName.test(a.name) && (!reVal || reVal.test(a.value))));
      }
      case 'xpath': {
        const out = new Set();
        for (const n of nodes) {
          try {
            const r = document.evaluate(arg, n, null, XPathResult.UNORDERED_NODE_SNAPSHOT_TYPE, null);
            for (let i = 0; i < r.snapshotLength; i++) if (r.snapshotItem(i).nodeType === 1) out.add(r.snapshotItem(i));
          } catch { /* bad xpath */ }
        }
        return [...out];
      }
      case 'if': case '-abp-has': case 'if-not': {
        let sub = subCache.get(arg);
        if (!sub) { sub = parse(/^\s*[>+~]/.test(arg) ? arg : ' ' + arg); subCache.set(arg, sub); }
        const want = op !== 'if-not';
        return nodes.filter(n => (run(sub.steps, n).length > 0) === want);
      }
      case 'watch-attr': return nodes;
      default: return []; // unsupported (others, shadow, matches-prop): do nothing rather than over-hide
    }
  }

  function startProcedural(selectors) {
    const filters = [];
    for (const s of selectors) { try { filters.push(parse(s)); } catch { /* skip */ } }
    const done = new WeakSet();
    const apply = () => {
      for (const f of filters) {
        for (const n of run(f.steps, document)) {
          if (f.action.type === 'hide') {
            if (done.has(n)) continue;
            done.add(n); n.style.setProperty('display', 'none', 'important');
          } else if (f.action.type === 'remove') n.remove();
          else if (f.action.type === 'remove-attr') { const re = toRegex(f.action.arg); for (const a of [...n.attributes]) if (re.test(a.name)) n.removeAttribute(a.name); }
          else if (f.action.type === 'remove-class') { const re = toRegex(f.action.arg); for (const c of [...n.classList]) if (re.test(c)) n.classList.remove(c); }
          else if (f.action.type === 'style') { if (!done.has(n)) { done.add(n); n.style.cssText += ';' + f.action.arg; } }
        }
      }
    };
    let timer = 0, last = 0;
    const schedule = () => {
      if (timer) return;
      const wait = Math.max(0, 200 - (Date.now() - last));
      timer = setTimeout(() => { timer = 0; last = Date.now(); apply(); }, wait);
    };
    const start = () => {
      schedule();
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) start(); else document.addEventListener('readystatechange', start, { once: true });
    document.addEventListener('DOMContentLoaded', schedule);
  }
})();
