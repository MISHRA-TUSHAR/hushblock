// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock scriptlet library.
//
// Each scriptlet is a self-contained function `(h, ...args)` that is serialized with
// Function.prototype.toString() into a MAIN-world content script at build time, so it
// must not reference anything from this module's scope: only `h` (helpers) and globals.
// Argument conventions follow the uBlock Origin filter syntax used by the filter lists.

// ---------------------------------------------------------------------------- helpers

export function helpers() {
  const win = window;
  const safe = {
    defineProperty: Object.defineProperty.bind(Object),
    getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor.bind(Object),
    jsonParse: JSON.parse.bind(JSON),
    jsonStringify: JSON.stringify.bind(JSON),
    Response: win.Response,
    Request: win.Request,
    MutationObserver: win.MutationObserver,
    addEventListener: EventTarget.prototype.addEventListener,
    errorStack: () => { try { throw new Error(); } catch (e) { return String(e.stack || ''); } },
  };
  const NEVER = /(?!)/;
  const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const h = {
    safe,
    NEVER,
    token() { return String.fromCharCode(Date.now() % 26 + 97) + Math.floor(Math.random() * 982451653 + 982451653).toString(36); },

    toRegex(pattern, flags) {
      if (pattern === undefined || pattern === '') return /^/;
      const m = /^\/(.+)\/([gimsu]*)$/.exec(pattern);
      if (m) { try { return new RegExp(m[1], flags ?? (m[2] || undefined)); } catch { return NEVER; } }
      return new RegExp(escapeRe(pattern), flags);
    },

    // `!pattern` negates. Empty pattern matches everything.
    matcher(raw = '') {
      const not = raw.startsWith('!');
      const re = h.toRegex(not ? raw.slice(1) : raw);
      return { any: raw === '', test: s => re.test(String(s)) !== not };
    },

    // "1000", "1000-", "-1000", "500-2000", "" (any)
    range(raw = '') {
      if (raw === '') return () => true;
      const not = raw.startsWith('!');
      const r = not ? raw.slice(1) : raw;
      let min = -Infinity, max = Infinity;
      if (r.includes('-')) {
        const [a, b] = r.split('-');
        if (a !== '') min = Number(a);
        if (b !== '') max = Number(b);
      } else { min = max = Number(r); }
      return v => { const n = Number(v) || 0; return (n >= min && n <= max) !== not; };
    },

    swallow(magic) {
      try {
        safe.addEventListener.call(win, 'error', ev => {
          if (typeof ev.message === 'string' && ev.message.includes(magic)) { ev.preventDefault(); ev.stopImmediatePropagation(); }
        }, true);
      } catch { /* not an EventTarget (non-browser) */ }
    },

    hostCandidates(hostname) {
      const out = ['*'];
      const labels = hostname.toLowerCase().split('.');
      for (let i = 0; i < labels.length; i++) {
        out.push(labels.slice(i).join('.'));
        // entity forms: "example.*" for example.co.uk, example.com, etc.
        for (let j = Math.max(i + 1, labels.length - 2); j < labels.length; j++) {
          out.push(labels.slice(i, j).join('.') + '.*');
        }
      }
      return out;
    },

    // Walk a dotted chain from `owner`, waiting (via setters) for missing intermediate
    // objects, then call handler(finalOwner, finalProp).
    trapChain(owner, chain, handler) {
      const pos = chain.indexOf('.');
      if (pos === -1) { handler(owner, chain); return; }
      const prop = chain.slice(0, pos), rest = chain.slice(pos + 1);
      const v = owner[prop];
      if (v instanceof Object || (typeof v === 'object' && v !== null)) { h.trapChain(v, rest, handler); return; }
      const desc = safe.getOwnPropertyDescriptor(owner, prop);
      if (desc && desc.configurable === false) return;
      let value = v;
      try {
        safe.defineProperty(owner, prop, {
          configurable: true,
          get() { return value; },
          set(a) { value = a; if (a instanceof Object) h.trapChain(a, rest, handler); },
        });
      } catch { /* non-configurable */ }
    },

    // Wrap obj[prop] (a function) with a Proxy that preserves toString() output.
    proxyApply(obj, prop, apply) {
      const target = obj && obj[prop];
      if (typeof target !== 'function') return;
      obj[prop] = new Proxy(target, { apply: (t, self, args) => apply(t, self, args) });
    },

    runAt(fn, when = 'loading') {
      const order = { loading: 1, asap: 1, interactive: 2, end: 2, complete: 3, idle: 3 };
      const want = order[when] || 1;
      const now = () => order[document.readyState] || 1;
      if (now() >= want) { fn(); return; }
      const ev = () => { if (now() >= want) { fn(); document.removeEventListener('readystatechange', ev, true); } };
      document.addEventListener('readystatechange', ev, true);
    },

    // Pairs of extra args: ['propsToMatch', 'url:/x/ method:POST', 'stay', '1', ...]
    varargs(list) {
      const o = {};
      for (let i = 0; i + 1 < list.length; i += 2) o[list[i]] = list[i + 1];
      return o;
    },

    // "url:/re/ method:GET" or a bare url pattern. Returns predicate(details).
    propsMatcher(raw) {
      if (raw === undefined || raw === '') return () => true;
      const tests = [];
      for (const part of raw.split(/\s+/)) {
        if (!part) continue;
        const m = /^(\w+):(.+)$/.exec(part);
        const key = m && !/^https?$/.test(m[1]) ? m[1] : 'url';
        const val = m && !/^https?$/.test(m[1]) ? m[2] : part;
        const re = h.toRegex(val);
        tests.push(d => re.test(String(d[key] ?? '')));
      }
      return d => tests.every(t => t(d));
    },

    // Object path utilities. Segments: "a.b.[].c" where "[]" means every element/value.
    findPaths(root, path, cb) {
      const segs = path.split('.');
      const walk = (obj, i) => {
        if (obj === null || typeof obj !== 'object') return;
        const seg = segs[i];
        const last = i === segs.length - 1;
        if (seg === '[-]' || seg === '{-}') {
          // Remove the whole element/property whose remaining path exists.
          const rest = segs.slice(i + 1).join('.');
          const keys = Object.keys(obj);
          for (let k = keys.length - 1; k >= 0; k--) {
            if (last || h.hasPath(obj[keys[k]], rest)) cb(obj, keys[k]);
          }
          return;
        }
        if (seg === '[]' || seg === '*') {
          for (const k of Object.keys(obj)) { if (last) cb(obj, k); else walk(obj[k], i + 1); }
          return;
        }
        if (!(seg in obj)) return;
        if (last) cb(obj, seg); else walk(obj[seg], i + 1);
      };
      walk(root, 0);
    },

    hasPath(root, path) {
      let found = false;
      const m = /^(.+?)\.\[=\]\.?(.*)$/.exec(path); // unsupported value matchers -> plain lookup
      h.findPaths(root, m ? m[1] : path, () => { found = true; });
      return found;
    },

    prune(obj, prunePaths, needlePaths) {
      if (obj === null || typeof obj !== 'object') return false;
      if (needlePaths.length && !needlePaths.every(p => h.hasPath(obj, p))) return false;
      let changed = false;
      for (const p of prunePaths) h.findPaths(obj, p, (owner, k) => {
        if (Array.isArray(owner)) owner.splice(Number(k), 1); else delete owner[k];
        changed = true;
      });
      return changed;
    },

    // Values accepted by set-constant / localStorage scriptlets.
    parseValue(raw) {
      switch (raw) {
        case 'undefined': return { ok: true, v: undefined };
        case 'null': return { ok: true, v: null };
        case 'true': return { ok: true, v: true };
        case 'false': return { ok: true, v: false };
        case "''": case 'emptyStr': case '': return { ok: true, v: '' };
        case 'emptyObj': case '{}': return { ok: true, v: {} };
        case 'emptyArr': case '[]': return { ok: true, v: [] };
        case 'noopFunc': return { ok: true, v: function () {} };
        case 'noopCallbackFunc': return { ok: true, v: function () { return function () {}; } };
        case 'trueFunc': return { ok: true, v: function () { return true; } };
        case 'falseFunc': return { ok: true, v: function () { return false; } };
        case 'throwFunc': return { ok: true, v: function () { throw ''; } };
        case 'yes': case 'no': case 'on': case 'off': return { ok: true, v: raw };
        case 'NaN': return { ok: true, v: NaN };
        case 'Infinity': return { ok: true, v: Infinity };
      }
      if (/^-?\d+(\.\d+)?$/.test(raw)) { const n = Number(raw); if (Math.abs(n) <= 0x7FFF) return { ok: true, v: n }; }
      const q = /^'(.*)'$/.exec(raw);
      if (q) return { ok: true, v: q[1] };
      return { ok: false };
    },

    // Hook XMLHttpRequest via prototype proxies (no subclass: toString stays native).
    // onOpen(method, url) -> state or null; rewrite(xhr, state, raw) -> replacement value.
    xhrHook(onOpen, rewrite) {
      const XHR = window.XMLHttpRequest;
      if (!XHR) return;
      const proto = XHR.prototype;
      const states = new WeakMap(), cache = new WeakMap();
      proto.open = new Proxy(proto.open, { apply(t, self, args) {
        const st = onOpen(String(args[0]).toUpperCase(), String(args[1]));
        if (st) states.set(self, st); else states.delete(self);
        cache.delete(self);
        return Reflect.apply(t, self, args);
      } });
      for (const prop of ['response', 'responseText']) {
        const d = Object.getOwnPropertyDescriptor(proto, prop);
        if (!d || !d.get) continue;
        Object.defineProperty(proto, prop, { ...d, get: new Proxy(d.get, { apply(t, self, args) {
          const raw = Reflect.apply(t, self, args);
          const st = states.get(self);
          if (!st || self.readyState !== 4) return raw;
          const c = cache.get(self);
          if (c && c.raw === raw && c.prop === prop) return c.out;
          let out = raw;
          try { out = rewrite(self, st, raw); } catch { out = raw; }
          cache.set(self, { raw, out, prop });
          return out;
        } }) });
      }
      return { proto, states };
    },

    // Observe DOM changes (incl. initial) and call fn; stops after `complete` unless stay.
    observe(fn, stay) {
      let pending = false;
      const run = () => { pending = false; try { fn(); } catch { /* ignore */ } };
      const schedule = () => { if (!pending) { pending = true; queueMicrotask(run); } };
      const mo = new safe.MutationObserver(schedule);
      const start = () => { run(); mo.observe(document, { childList: true, subtree: true, attributes: true }); };
      if (document.documentElement) start(); else h.runAt(start, 'interactive');
      if (!stay) h.runAt(() => setTimeout(() => mo.disconnect(), 5000), 'complete');
    },
  };
  return h;
}

// ---------------------------------------------------------------------------- scriptlets

export const SCRIPTLETS = {
  'abort-on-property-read'(h, chain) {
    if (!chain) return;
    const magic = h.token(); h.swallow(magic);
    const abort = () => { throw new ReferenceError(magic); };
    h.trapChain(window, chain, (owner, prop) => {
      try { Object.defineProperty(owner, prop, { configurable: true, get: abort, set() {} }); } catch { /* */ }
    });
  },

  'abort-on-property-write'(h, chain) {
    if (!chain) return;
    const magic = h.token(); h.swallow(magic);
    h.trapChain(window, chain, (owner, prop) => {
      try {
        delete owner[prop];
        Object.defineProperty(owner, prop, { configurable: true, get() { return undefined; }, set() { throw new ReferenceError(magic); } });
      } catch { /* */ }
    });
  },

  'abort-current-script'(h, target, needle = '', context = '') {
    if (!target) return;
    const reNeedle = h.toRegex(needle);
    const reContext = h.toRegex(context);
    const magic = h.token(); h.swallow(magic);
    const thisScript = document.currentScript;
    const getText = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent').get;
    const scriptText = e => {
      let t = getText.call(e);
      if (t.trim() === '' && e.src.startsWith('data:')) {
        const m = /^data:([^,]*),(.+)$/.exec(e.src.trim());
        if (m) { try { t = m[1].endsWith(';base64') ? atob(m[2]) : decodeURIComponent(m[2]); } catch { /* */ } }
      }
      return t;
    };
    const validate = () => {
      const e = document.currentScript;
      if (!(e instanceof HTMLScriptElement) || e === thisScript) return;
      if (context !== '' && !reContext.test(e.src)) return;
      if (!reNeedle.test(scriptText(e))) return;
      throw new ReferenceError(magic);
    };
    h.trapChain(window, target, (owner, prop) => {
      let value = owner[prop];
      const desc = Object.getOwnPropertyDescriptor(owner, prop);
      if (desc && desc.get !== undefined) {
        const g = desc.get, s = desc.set;
        try {
          Object.defineProperty(owner, prop, { configurable: true,
            get() { validate(); return g.call(this); },
            set(a) { validate(); if (s) s.call(this, a); } });
        } catch { /* */ }
        return;
      }
      try {
        Object.defineProperty(owner, prop, { configurable: true,
          get() { validate(); return value; },
          set(a) { validate(); value = a; } });
      } catch { /* */ }
    });
  },

  'abort-current-inline-script'(h, target, needle = '') {
    // Same as abort-current-script but only for inline scripts.
    if (!target) return;
    const reNeedle = h.toRegex(needle);
    const magic = h.token(); h.swallow(magic);
    const thisScript = document.currentScript;
    const validate = () => {
      const e = document.currentScript;
      if (!(e instanceof HTMLScriptElement) || e === thisScript || e.src !== '') return;
      if (!reNeedle.test(e.textContent)) return;
      throw new ReferenceError(magic);
    };
    h.trapChain(window, target, (owner, prop) => {
      let value = owner[prop];
      try {
        Object.defineProperty(owner, prop, { configurable: true,
          get() { validate(); return value; }, set(a) { validate(); value = a; } });
      } catch { /* */ }
    });
  },

  'abort-on-stack-trace'(h, chain, needle = '') {
    if (!chain || !needle) return;
    const re = h.toRegex(needle);
    const magic = h.token(); h.swallow(magic);
    const check = () => { if (re.test(h.safe.errorStack())) throw new ReferenceError(magic); };
    h.trapChain(window, chain, (owner, prop) => {
      let value = owner[prop];
      try {
        Object.defineProperty(owner, prop, { configurable: true,
          get() { check(); return value; }, set(a) { check(); value = a; } });
      } catch { /* */ }
    });
  },

  'set-constant'(h, chain, rawValue = '', ...extra) {
    if (!chain) return;
    const parsed = h.parseValue(rawValue);
    if (!parsed.ok) return;
    const opts = h.varargs(extra);
    let value = parsed.v;
    if (extra.includes('asFunction')) { const v = value; value = function () { return v; }; }
    else if (extra.includes('asCallback')) { const v = value; value = function () { return function () { return v; }; }; }
    else if (extra.includes('asResolved')) value = Promise.resolve(value);
    else if (extra.includes('asRejected')) value = Promise.reject(value);
    const trusted = value;
    const define = (owner, prop) => {
      const desc = Object.getOwnPropertyDescriptor(owner, prop);
      if (desc && desc.configurable === false) return;
      try {
        Object.defineProperty(owner, prop, { configurable: true, enumerable: desc ? desc.enumerable : true,
          get() { return trusted; }, set() {} });
      } catch { /* */ }
    };
    const apply = () => h.trapChain(window, chain, define);
    if (opts.runAt) h.runAt(apply, opts.runAt); else apply();
  },

  'trusted-set-constant'(h, chain, rawValue = '', ...extra) {
    if (!chain) return;
    let parsed = h.parseValue(rawValue);
    if (!parsed.ok) {
      try { parsed = { ok: true, v: JSON.parse(rawValue) }; } catch { parsed = { ok: true, v: rawValue }; }
    }
    const value = parsed.v;
    h.trapChain(window, chain, (owner, prop) => {
      const desc = Object.getOwnPropertyDescriptor(owner, prop);
      if (desc && desc.configurable === false) return;
      try { Object.defineProperty(owner, prop, { configurable: true, get() { return value; }, set() {} }); } catch { /* */ }
    });
  },

  'trusted-replace-argument'(h, chain = '', argpos = '', argraw = '', ...extra) {
    if (!chain || argpos === '') return;
    const opts = h.varargs(extra);
    const reCond = opts.condition ? h.toRegex(opts.condition) : null;
    const pos = parseInt(argpos, 10);
    if (Number.isNaN(pos)) return;
    let replacer;
    const repl = /^repl:\/(.+)\/(.*)\/$/.exec(argraw);
    if (repl) {
      const re = new RegExp(repl[1]);
      replacer = a => String(a).replace(re, repl[2]);
    } else {
      let parsed = h.parseValue(argraw);
      if (!parsed.ok) { try { parsed = { ok: true, v: JSON.parse(argraw) }; } catch { parsed = { ok: true, v: argraw }; } }
      replacer = () => parsed.v;
    }
    const dot = chain.lastIndexOf('.');
    const ownerPath = dot === -1 ? '' : chain.slice(0, dot);
    const prop = dot === -1 ? chain : chain.slice(dot + 1);
    let owner = window;
    for (const seg of ownerPath ? ownerPath.split('.') : []) { owner = owner && owner[seg]; }
    if (!owner) return;
    h.proxyApply(owner, prop, (t, self, args) => {
      const i = pos >= 0 ? pos : args.length + pos;
      if (i >= 0 && (!reCond || reCond.test(String(args[i])))) args[i] = replacer(args[i]);
      return Reflect.apply(t, self, args);
    });
  },

  'addEventListener-defuser'(h, type = '', pattern = '') {
    const reType = h.matcher(type), reHandler = h.matcher(pattern);
    h.proxyApply(EventTarget.prototype, 'addEventListener', (t, self, args) => {
      let fnStr = '';
      try { fnStr = String(args[1] && (typeof args[1] === 'function' ? args[1] : args[1].handleEvent)); } catch { /* */ }
      if ((reType.any || reType.test(args[0])) && (reHandler.any || reHandler.test(fnStr))) return;
      return Reflect.apply(t, self, args);
    });
  },

  'no-setTimeout-if'(h, needle = '', delay = '') {
    const m = h.matcher(needle), r = h.range(delay);
    h.proxyApply(window, 'setTimeout', (t, self, args) => {
      const s = String(args[0]);
      if (!(m.any && delay === '') && m.test(s) && r(args[1])) { args[0] = function () {}; }
      return Reflect.apply(t, self, args);
    });
  },

  'no-setInterval-if'(h, needle = '', delay = '') {
    const m = h.matcher(needle), r = h.range(delay);
    h.proxyApply(window, 'setInterval', (t, self, args) => {
      const s = String(args[0]);
      if (!(m.any && delay === '') && m.test(s) && r(args[1])) { args[0] = function () {}; }
      return Reflect.apply(t, self, args);
    });
  },

  'no-requestAnimationFrame-if'(h, needle = '') {
    const m = h.matcher(needle);
    h.proxyApply(window, 'requestAnimationFrame', (t, self, args) => {
      if (m.test(String(args[0]))) args[0] = function () {};
      return Reflect.apply(t, self, args);
    });
  },

  'nano-setInterval-booster'(h, needle = '', delay = '1000', boost = '0.05') {
    const re = h.toRegex(needle === '*' ? '' : needle);
    const d = delay === '*' ? -1 : parseInt(delay, 10) || 1000;
    let b = parseFloat(boost); if (!(b >= 0.001 && b <= 50)) b = 0.05;
    h.proxyApply(window, 'setInterval', (t, self, args) => {
      if ((d === -1 || args[1] === d) && re.test(String(args[0]))) args[1] = (args[1] || 0) * b;
      return Reflect.apply(t, self, args);
    });
  },

  'nano-setTimeout-booster'(h, needle = '', delay = '1000', boost = '0.05') {
    const re = h.toRegex(needle === '*' ? '' : needle);
    const d = delay === '*' ? -1 : parseInt(delay, 10) || 1000;
    let b = parseFloat(boost); if (!(b >= 0.001 && b <= 50)) b = 0.05;
    h.proxyApply(window, 'setTimeout', (t, self, args) => {
      if ((d === -1 || args[1] === d) && re.test(String(args[0]))) args[1] = (args[1] || 0) * b;
      return Reflect.apply(t, self, args);
    });
  },

  'window.open-defuser'(h, pattern = '', delay = '', decoy = '') {
    const m = h.matcher(pattern);
    // Legacy syntax: first arg '0'/'1' meant "defuse all"/"defuse none".
    if (pattern === '1') return;
    const all = pattern === '' || pattern === '0';
    h.proxyApply(window, 'open', (t, self, args) => {
      const url = String(args[0] ?? '');
      if (!all && !m.test(url)) return Reflect.apply(t, self, args);
      // Return a harmless fake window so pages that check the return value keep working.
      return new Proxy(window, { get(target, prop) {
        if (prop === 'closed') return false;
        const v = target[prop];
        return typeof v === 'function' ? function () {} : v;
      }, set() { return true; } });
    });
  },

  'nowebrtc'() {
    const rtcName = window.RTCPeerConnection ? 'RTCPeerConnection' : (window.webkitRTCPeerConnection ? 'webkitRTCPeerConnection' : '');
    if (!rtcName) return;
    const log = console.log.bind(console);
    const pc = function (cfg) { log('Document tried to create an RTCPeerConnection:', cfg); };
    const noop = function () {};
    pc.prototype = { close: noop, createDataChannel: noop, createOffer: noop, setRemoteDescription: noop, toString() { return '[object RTCPeerConnection]'; } };
    const z = window[rtcName];
    window[rtcName] = pc.bind(window);
    if (z && z.prototype) z.prototype.createDataChannel = function () { return { close: noop, send: noop }; }.bind(null);
  },

  'remove-node-text'(h, nodeName = '', pattern = '', ...extra) {
    if (!nodeName) return;
    const reNode = h.toRegex(nodeName.includes('/') ? nodeName : `/^${nodeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$/i`);
    const reText = h.toRegex(pattern);
    const opts = h.varargs(extra);
    const reCond = opts.condition ? h.toRegex(opts.condition) : null;
    const handle = node => {
      const parent = node.nodeType === 3 ? node.parentElement : node;
      if (!parent || !reNode.test(node.nodeType === 3 ? (parent.nodeName || '') : node.nodeName)) return;
      const text = node.textContent;
      if (!reText.test(text) || (reCond && !reCond.test(text))) return;
      node.textContent = '';
    };
    const mo = new MutationObserver(muts => {
      for (const mu of muts) for (const n of mu.addedNodes) {
        if (n.nodeType === 3 || n.nodeType === 1) handle(n);
        if (n.nodeType === 1 && n.firstChild && n.firstChild.nodeType === 3) handle(n.firstChild);
      }
    });
    mo.observe(document, { childList: true, subtree: true });
    if (!extra.includes('stay')) h.runAt(() => setTimeout(() => mo.disconnect(), 1000), 'complete');
  },

  'replace-node-text'(h, nodeName = '', pattern = '', replacement = '', ...extra) {
    if (!nodeName || pattern === '') return;
    const reNode = new RegExp(`^${nodeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const reText = h.toRegex(pattern, 'gms');
    const opts = h.varargs(extra);
    const reCond = opts.condition ? h.toRegex(opts.condition) : null;
    let sedCount = opts.sedCount ? parseInt(opts.sedCount, 10) : 0;
    const handle = node => {
      const el = node.nodeType === 3 ? node.parentElement : node;
      if (!el || !reNode.test(el.nodeName)) return false;
      const text = node.textContent;
      if (reCond && !reCond.test(text)) return false;
      reText.lastIndex = 0;
      if (!reText.test(text)) return false;
      reText.lastIndex = 0;
      node.textContent = text.replace(reText, replacement);
      return true;
    };
    const mo = new MutationObserver(muts => {
      for (const mu of muts) for (const n of mu.addedNodes) {
        let hit = false;
        if (n.nodeType === 1 && n.firstChild && n.firstChild.nodeType === 3) hit = handle(n.firstChild);
        else if (n.nodeType === 3) hit = handle(n);
        if (hit && sedCount > 0 && --sedCount === 0) { mo.disconnect(); return; }
      }
    });
    mo.observe(document, { childList: true, subtree: true });
    if (!extra.includes('stay')) h.runAt(() => setTimeout(() => mo.disconnect(), 1000), 'complete');
  },

  'remove-attr'(h, attrs = '', selector = '', behavior = '') {
    const names = attrs.split(/\s*\|\s*|\s+/).filter(Boolean);
    if (!names.length) return;
    const sel = selector || names.map(n => `[${CSS.escape(n)}]`).join(',');
    const run = () => {
      let els; try { els = document.querySelectorAll(sel); } catch { return; }
      for (const el of els) for (const n of names) el.removeAttribute(n);
    };
    const go = () => h.observe(run, behavior.includes('stay'));
    if (behavior.includes('asap') || behavior === '') go(); else h.runAt(go, behavior.includes('complete') ? 'complete' : 'interactive');
  },

  'remove-class'(h, classes = '', selector = '', behavior = '') {
    const names = classes.split(/\s*\|\s*|\s+/).filter(Boolean);
    if (!names.length) return;
    const sel = selector || names.map(n => `.${CSS.escape(n)}`).join(',');
    const run = () => {
      let els; try { els = document.querySelectorAll(sel); } catch { return; }
      for (const el of els) el.classList.remove(...names);
    };
    const go = () => h.observe(run, behavior.includes('stay'));
    if (behavior.includes('asap') || behavior === '') go(); else h.runAt(go, behavior.includes('complete') ? 'complete' : 'interactive');
  },

  'set-attr'(h, selector = '', attr = '', value = '') {
    if (!selector || !attr) return;
    if (/^on/i.test(attr)) return;
    if (!/^(?:''|true|false|-?\d+|\[.+\])?$/.test(value)) value = '';
    h.observe(() => {
      let els; try { els = document.querySelectorAll(selector); } catch { return; }
      for (const el of els) {
        const v = value.startsWith('[') ? (el.getAttribute(value.slice(1, -1)) ?? '') : (value === "''" ? '' : value);
        if (el.getAttribute(attr) !== v) el.setAttribute(attr, v);
      }
    }, true);
  },

  'trusted-set-attr'(h, selector = '', attr = '', value = '') {
    if (!selector || !attr) return;
    h.observe(() => {
      let els; try { els = document.querySelectorAll(selector); } catch { return; }
      for (const el of els) if (el.getAttribute(attr) !== value) el.setAttribute(attr, value);
    }, true);
  },

  'prevent-xhr'(h, props = '', directive = '') {
    const match = h.propsMatcher(props);
    const hook = h.xhrHook((method, url) => (match({ method, url }) ? { url } : null),
      (xhr, st, raw) => (xhr.responseType === 'json' ? {} : ''));
    if (!hook) return;
    const body = directive === 'true' ? 'true' : (directive.startsWith('/') ? '' : directive);
    // Requests we match are never sent: fake a successful empty response instead.
    hook.proto.send = new Proxy(hook.proto.send, { apply(t, self, args) {
      const st = hook.states.get(self);
      if (!st) return Reflect.apply(t, self, args);
      try {
        Object.defineProperties(self, {
          readyState: { configurable: true, value: 4 }, status: { configurable: true, value: 200 },
          statusText: { configurable: true, value: 'OK' }, responseURL: { configurable: true, value: st.url },
          responseText: { configurable: true, value: body },
          response: { configurable: true, value: self.responseType === 'json' ? {} : body },
        });
      } catch { /* */ }
      setTimeout(() => {
        for (const ev of ['readystatechange', 'load', 'loadend']) self.dispatchEvent(new Event(ev));
      }, 1);
    } });
  },

  'prevent-fetch'(h, props = '', body = '', type = '') {
    const match = h.propsMatcher(props);
    const bodies = { '': '', emptyObj: '{}', emptyArr: '[]', emptyStr: '', true: 'true', false: 'false' };
    const text = body in bodies ? bodies[body] : '';
    h.proxyApply(window, 'fetch', (t, self, args) => {
      let url = '', method = 'GET';
      try {
        if (args[0] instanceof Request) { url = args[0].url; method = args[0].method; }
        else { url = String(args[0]); if (args[1] && args[1].method) method = String(args[1].method).toUpperCase(); }
      } catch { /* */ }
      if (!match({ url, method })) return Reflect.apply(t, self, args);
      const res = new Response(text, { status: 200, statusText: 'OK', headers: { 'Content-Length': String(text.length) } });
      const rtype = type === 'opaque' ? 'opaque' : type === 'cors' ? 'cors' : 'basic';
      try { Object.defineProperty(res, 'url', { value: url }); Object.defineProperty(res, 'type', { value: rtype }); } catch { /* */ }
      return Promise.resolve(res);
    });
  },

  'json-prune'(h, prunePaths = '', needlePaths = '', ...extra) {
    const prune = prunePaths.split(/ +/).filter(Boolean);
    const needle = needlePaths.split(/ +/).filter(Boolean);
    if (!prune.length) return;
    const opts = h.varargs(extra);
    const stackNeedle = opts.stackToMatch ? h.toRegex(opts.stackToMatch) : null;
    const apply = obj => {
      if (stackNeedle && !stackNeedle.test(h.safe.errorStack())) return obj;
      h.prune(obj, prune, needle);
      return obj;
    };
    h.proxyApply(JSON, 'parse', (t, self, args) => apply(Reflect.apply(t, self, args)));
    h.proxyApply(Response.prototype, 'json', (t, self, args) => Reflect.apply(t, self, args).then(o => apply(o)));
  },

  'json-prune-fetch-response'(h, prunePaths = '', needlePaths = '', ...extra) {
    const prune = prunePaths.split(/ +/).filter(Boolean);
    const needle = needlePaths.split(/ +/).filter(Boolean);
    const opts = h.varargs(extra);
    const match = h.propsMatcher(opts.propsToMatch);
    if (!prune.length) return;
    h.proxyApply(window, 'fetch', (t, self, args) => {
      const p = Reflect.apply(t, self, args);
      let url = '', method = 'GET';
      try {
        if (args[0] instanceof Request) { url = args[0].url; method = args[0].method; }
        else { url = String(args[0]); if (args[1] && args[1].method) method = String(args[1].method).toUpperCase(); }
      } catch { /* */ }
      if (!match({ url, method })) return p;
      return p.then(res => res.clone().json().then(obj => {
        if (!h.prune(obj, prune, needle)) return res;
        const out = new Response(JSON.stringify(obj), { status: res.status, statusText: res.statusText, headers: res.headers });
        try { Object.defineProperty(out, 'url', { value: res.url }); Object.defineProperty(out, 'type', { value: res.type }); } catch { /* */ }
        return out;
      }).catch(() => res));
    });
  },

  'json-prune-xhr-response'(h, prunePaths = '', needlePaths = '', ...extra) {
    const prune = prunePaths.split(/ +/).filter(Boolean);
    const needle = needlePaths.split(/ +/).filter(Boolean);
    const opts = h.varargs(extra);
    const match = h.propsMatcher(opts.propsToMatch);
    if (!prune.length) return;
    h.xhrHook((method, url) => (match({ method, url }) ? true : null), (xhr, st, raw) => {
      if (typeof raw === 'string') {
        const obj = JSON.parse(raw);
        return h.prune(obj, prune, needle) ? JSON.stringify(obj) : raw;
      }
      if (raw && typeof raw === 'object' && !(raw instanceof ArrayBuffer) && !(raw instanceof Blob)) h.prune(raw, prune, needle);
      return raw;
    });
  },

  'trusted-replace-fetch-response'(h, pattern = '', replacement = '', props = '') {
    if (pattern === '') return;
    const re = pattern === '*' ? /^[\s\S]*$/ : h.toRegex(pattern, 'gms');
    const match = h.propsMatcher(props);
    h.proxyApply(window, 'fetch', (t, self, args) => {
      const p = Reflect.apply(t, self, args);
      let url = '';
      try { url = args[0] instanceof Request ? args[0].url : String(args[0]); } catch { /* */ }
      if (!match({ url, method: 'GET' })) return p;
      return p.then(res => res.clone().text().then(text => {
        re.lastIndex = 0;
        const out = text.replace(re, replacement);
        if (out === text) return res;
        const r = new Response(out, { status: res.status, statusText: res.statusText, headers: res.headers });
        try { Object.defineProperty(r, 'url', { value: res.url }); Object.defineProperty(r, 'type', { value: res.type }); } catch { /* */ }
        return r;
      }).catch(() => res));
    });
  },

  'trusted-replace-xhr-response'(h, pattern = '', replacement = '', props = '') {
    if (pattern === '') return;
    const re = pattern === '*' ? /^[\s\S]*$/ : h.toRegex(pattern, 'gms');
    const match = h.propsMatcher(props);
    h.xhrHook((method, url) => (match({ method, url }) ? true : null), (xhr, st, raw) => {
      if (typeof raw !== 'string') return raw;
      re.lastIndex = 0;
      return raw.replace(re, replacement);
    });
  },

  'noeval'() {
    window.eval = new Proxy(window.eval, { apply() { return undefined; } });
  },

  'noeval-if'(h, needle = '') {
    const m = h.matcher(needle);
    window.eval = new Proxy(window.eval, { apply(t, self, args) {
      if (m.test(String(args[0]))) return undefined;
      return Reflect.apply(t, self, args);
    } });
  },

  'bab-defuser'() {
    const fake = { onDetected() { return fake; }, onNotDetected(f) { try { f && f(); } catch { /* */ } return fake; },
      on(det, f) { if (!det) try { f && f(); } catch { /* */ } return fake; }, check() {}, emitEvent() { return fake; },
      clearEvent() {}, setOption() { return fake; } };
    for (const n of ['blockAdBlock', 'BlockAdBlock', 'sniffAdBlock', 'SniffAdBlock']) {
      try { Object.defineProperty(window, n, { configurable: true, get() { return n[0] === 'B' || n[0] === 'S' ? function () { return fake; } : fake; }, set() {} }); } catch { /* */ }
    }
  },

  'fuckadblock-defuser'() {
    const fake = { onDetected() { return fake; }, onNotDetected(f) { try { f && f(); } catch { /* */ } return fake; },
      on(det, f) { if (!det) try { f && f(); } catch { /* */ } return fake; }, check() {}, emitEvent() { return fake; },
      clearEvent() {}, setOption() { return fake; } };
    for (const n of ['fuckAdBlock', 'FuckAdBlock', 'blockAdBlock', 'BlockAdBlock']) {
      try { Object.defineProperty(window, n, { configurable: true, get() { return /^[FB]/.test(n) ? function () { return fake; } : fake; }, set() {} }); } catch { /* */ }
    }
  },

  'popads-dummy'() {
    for (const n of ['PopAds', 'popns']) {
      try { Object.defineProperty(window, n, { configurable: true, get() { return {}; }, set() {} }); } catch { /* */ }
    }
  },

  'set-cookie'(h, name = '', value = '', path = '') {
    if (!name) return;
    const allowed = ['accept', 'accepted', 'reject', 'rejected', 'allow', 'deny', 'true', 'false', 'yes', 'no',
      'y', 'n', 'ok', 'on', 'off', 'enable', 'enabled', 'disable', 'disabled', 'necessary', 'required',
      'hide', 'hidden', 'essential', 'nonessential', 'checked', 'unchecked', 'dismiss', 'dismissed', '', 'emptyStr'];
    let v = value;
    if (!allowed.includes(v.toLowerCase()) && !/^-?\d+$/.test(v)) return;
    if (v === 'emptyStr') v = '';
    const p = path === 'none' ? '' : '; path=' + (path || '/');
    h.runAt(() => { document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(v)}${p}`; }, 'loading');
  },

  'trusted-set-cookie'(h, name = '', value = '', offset = '', path = '') {
    if (!name) return;
    let expires = '';
    if (/^\d+$/.test(offset)) expires = '; expires=' + new Date(Date.now() + Number(offset) * 1000).toUTCString();
    const p = path === 'none' ? '' : '; path=' + (path || '/');
    document.cookie = `${encodeURIComponent(name)}=${value}${expires}${p}`;
  },

  'cookie-remover'(h, needle = '') {
    const re = h.toRegex(needle);
    const remove = () => {
      for (const c of document.cookie.split(';')) {
        const name = c.split('=')[0].trim();
        if (!name || !re.test(name)) continue;
        const parts = location.hostname.split('.');
        for (let i = 0; i < parts.length - 1; i++) {
          const d = parts.slice(i).join('.');
          for (const domain of ['', `; domain=${d}`, `; domain=.${d}`]) {
            document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domain}`;
          }
        }
      }
    };
    remove();
    window.addEventListener('beforeunload', remove);
    h.runAt(remove, 'complete');
  },

  'set-local-storage-item'(h, key = '', value = '') {
    if (!key) return;
    try {
      if (value === '$remove$') { localStorage.removeItem(key); return; }
      const map = { undefined: 'undefined', null: 'null', false: 'false', true: 'true', emptyObj: '{}', emptyArr: '[]', '': '', "''": '', yes: 'yes', no: 'no', on: 'on', off: 'off', accept: 'accept', reject: 'reject' };
      let v;
      if (value in map) v = map[value];
      else if (/^-?\d+$/.test(value) && Math.abs(Number(value)) <= 0x7FFF) v = value;
      else return;
      localStorage.setItem(key, v);
    } catch { /* storage blocked */ }
  },

  'set-session-storage-item'(h, key = '', value = '') {
    if (!key) return;
    try {
      if (value === '$remove$') { sessionStorage.removeItem(key); return; }
      const map = { undefined: 'undefined', null: 'null', false: 'false', true: 'true', emptyObj: '{}', emptyArr: '[]', '': '' };
      if (value in map) sessionStorage.setItem(key, map[value]);
      else if (/^-?\d+$/.test(value)) sessionStorage.setItem(key, value);
    } catch { /* */ }
  },

  'trusted-set-local-storage-item'(h, key = '', value = '') {
    if (!key) return;
    try { if (value === '$remove$') localStorage.removeItem(key); else localStorage.setItem(key, value === '$now$' ? String(Date.now()) : value); } catch { /* */ }
  },

  'prevent-innerHTML'(h, selector = '', pattern = '') {
    const re = h.toRegex(pattern);
    const d = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (!d || !d.set) return;
    Object.defineProperty(Element.prototype, 'innerHTML', { ...d, set(v) {
      if ((selector === '' || this.matches(selector)) && re.test(String(v))) return;
      d.set.call(this, v);
    } });
  },

  'disable-newtab-links'() {
    document.addEventListener('click', ev => {
      let t = ev.target;
      while (t && t.localName !== 'a') t = t.parentNode;
      if (t && t.getAttribute('target') === '_blank') { ev.stopPropagation(); ev.preventDefault(); }
    }, true);
  },
};

// Short names used by filter lists -> canonical names above.
export const ALIASES = {
  aopr: 'abort-on-property-read', aopw: 'abort-on-property-write',
  acs: 'abort-current-script', acis: 'abort-current-inline-script',
  'abort-current-inline-script': 'abort-current-inline-script',
  aost: 'abort-on-stack-trace', set: 'set-constant', 'trusted-set': 'trusted-set-constant',
  aeld: 'addEventListener-defuser', 'prevent-addEventListener': 'addEventListener-defuser',
  nostif: 'no-setTimeout-if', 'prevent-setTimeout': 'no-setTimeout-if', 'setTimeout-defuser': 'no-setTimeout-if',
  nosiif: 'no-setInterval-if', 'prevent-setInterval': 'no-setInterval-if', 'setInterval-defuser': 'no-setInterval-if',
  norafif: 'no-requestAnimationFrame-if', 'prevent-requestAnimationFrame': 'no-requestAnimationFrame-if',
  'nano-sib': 'nano-setInterval-booster', 'nano-stb': 'nano-setTimeout-booster',
  nowoif: 'window.open-defuser', 'no-window-open-if': 'window.open-defuser', 'prevent-window-open': 'window.open-defuser',
  rmnt: 'remove-node-text', rpnt: 'replace-node-text', 'trusted-rpnt': 'replace-node-text',
  'trusted-replace-node-text': 'replace-node-text',
  ra: 'remove-attr', rc: 'remove-class',
  'no-xhr-if': 'prevent-xhr', 'no-fetch-if': 'prevent-fetch',
  'trusted-rpfr': 'trusted-replace-fetch-response', 'trusted-rpxr': 'trusted-replace-xhr-response',
  nobab: 'bab-defuser', 'prevent-bab': 'bab-defuser',
  nofab: 'fuckadblock-defuser', 'fuckadblock.js-3.2.0': 'fuckadblock-defuser',
  'popads.net': 'abort-on-property-read-popads',
  'cookie-remover': 'cookie-remover', 'remove-cookie': 'cookie-remover',
  'trusted-set-cookie': 'trusted-set-cookie', 'set-local-storage-item': 'set-local-storage-item',
  'set-session-storage-item': 'set-session-storage-item', 'dnt': 'disable-newtab-links',
  'trusted-set-local-storage-item': 'trusted-set-local-storage-item',
  'noeval-if': 'noeval-if', 'prevent-eval-if': 'noeval-if',
};
