#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock build: downloads filter lists (uBO / EasyList syntax) and compiles them into
// a Manifest V3 extension in dist/:
//   - network filters      -> static declarativeNetRequest rulesets (one per list)
//   - regex network filters -> rulesets/regex.json, added as dynamic rules at runtime
//   - cosmetic filters     -> cosmetic/*.json, injected by the background worker
//   - scriptlets (##+js)   -> scriptlets/<name>.js, registered per-host in the MAIN world
//
// Usage: node build/compile.mjs [--offline]   (--offline reuses build/.cache)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCRIPTLETS, ALIASES, helpers } from '../src/scriptlets/library.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const FINAL = path.join(ROOT, 'dist');
const DIST = path.join(ROOT, 'dist.tmp'); // built here, then swapped in atomically
const CACHE = path.join(ROOT, 'build', '.cache');
const OFFLINE = process.argv.includes('--offline');

// ---------------------------------------------------------------------------- fetch

async function fetchText(url) {
  if (url.startsWith('file:')) return fs.readFileSync(path.join(ROOT, url.slice(5)), 'utf8');
  const cacheFile = path.join(CACHE, encodeURIComponent(url));
  if (OFFLINE && fs.existsSync(cacheFile)) return fs.readFileSync(cacheFile, 'utf8');
  const res = await fetch(url, { headers: { 'User-Agent': 'hushblock-build' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(cacheFile, text);
  return text;
}

// ---------------------------------------------------------------------------- preprocessor

// We behave like an MV3 uBO build on desktop Chromium.
const ENV = {
  env_chromium: true, env_mv3: true, ext_ubol: true, ext_ublock: true, cap_user_stylesheet: true,
  env_firefox: false, env_safari: false, env_mobile: false, env_legacy: false, env_edge: false,
  cap_html_filtering: false, cap_ipaddress: false, adguard: false, ext_abp: false, false: false,
};

function evalCondition(expr) {
  // Supports !, &&, || and parentheses over ENV tokens.
  const js = expr.replace(/[a-z_][a-z0-9_]*/gi, t => (ENV[t] ? 'true' : 'false'));
  if (!/^[truefals!&|() ]*$/.test(js)) return false;
  try { return Function(`"use strict";return (${js});`)(); } catch { return false; }
}

async function loadList(url, depth = 0) {
  const text = await fetchText(url);
  const out = [];
  const stack = []; // each entry: is current block active
  const active = () => stack.every(Boolean);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('!#if ')) { stack.push(evalCondition(line.slice(5).trim())); continue; }
    if (line.startsWith('!#else')) { stack.push(!stack.pop()); continue; }
    if (line.startsWith('!#endif')) { stack.pop(); continue; }
    if (!active()) continue;
    if (line.startsWith('!#include ') && depth < 3 && !url.startsWith('file:')) {
      const sub = new URL(line.slice(10).trim(), url).href;
      if (new URL(sub).host === new URL(url).host) out.push(...await loadList(sub, depth + 1));
      continue;
    }
    if (line === '' || line.startsWith('!') || (line.startsWith('[') && line.endsWith(']'))) continue;
    out.push(line);
  }
  return out;
}

// ---------------------------------------------------------------------------- helpers

const isAscii = s => /^[\x20-\x7e]*$/.test(s);
const validHost = h => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9_-]*[a-z0-9])?)*$/.test(h);
const validEntity = h => /^[a-z0-9.-]+\.\*$/.test(h);

function splitUnescaped(s, sep) {
  const out = []; let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === sep) { cur += sep; i++; continue; }
    if (s[i] === sep) { out.push(cur); cur = ''; continue; }
    cur += s[i];
  }
  out.push(cur);
  return out;
}

// ---------------------------------------------------------------------------- network filters

const TYPE_MAP = {
  script: ['script'], image: ['image'], stylesheet: ['stylesheet'], css: ['stylesheet'],
  xmlhttprequest: ['xmlhttprequest'], xhr: ['xmlhttprequest'], subdocument: ['sub_frame'],
  frame: ['sub_frame'], font: ['font'], media: ['media'], object: ['object'],
  'object-subrequest': ['object'], ping: ['ping'], beacon: ['ping'], websocket: ['websocket'],
  other: ['other'], webtransport: ['webtransport'], document: ['main_frame'], doc: ['main_frame'],
};
const ALL_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'media', 'websocket', 'webtransport', 'other'];

// Redirect resource tokens -> files in src/resources. Unknown tokens fall back to a plain block.
const REDIRECTS = {
  'noopjs': 'noop.js', 'noop.js': 'noop.js', 'abp-resource:blank-js': 'noop.js',
  'googletagservices_gpt.js': 'noop.js', 'googletagservices.com/gpt.js': 'noop.js',
  'google-ima.js': 'noop.js', 'googlesyndication_adsbygoogle.js': 'noop.js',
  'googlesyndication.com/adsbygoogle.js': 'noop.js', 'amazon_apstag.js': 'noop.js',
  'google-analytics_analytics.js': 'ga.js', 'google-analytics.com/analytics.js': 'ga.js',
  'google-analytics_ga.js': 'ga.js', 'googletagmanager_gtm.js': 'gtm.js',
  'googletagmanager.com/gtm.js': 'gtm.js', 'noopcss': 'noop.css', 'noop.css': 'noop.css',
  'nooptext': 'noop.txt', 'noop.txt': 'noop.txt', 'empty': 'noop.txt', 'noop.json': 'noop.json',
  'noopframe': 'noop.html', 'noop.html': 'noop.html', 'click2load.html': 'noop.html',
  '1x1.gif': '1x1.gif', '1x1-transparent.gif': '1x1.gif', '2x2.png': '1x1.gif',
  '2x2-transparent.png': '1x1.gif', '3x2.png': '1x1.gif', '3x2-transparent.png': '1x1.gif',
  '32x32.png': '1x1.gif', '32x32-transparent.png': '1x1.gif',
  'noop-1s.mp4': 'noop-1s.mp4', 'noopmp4-1s': 'noop-1s.mp4', 'noop-0.1s.mp3': 'noop-1s.mp4',
  'noopmp3-0.1s': 'noop-1s.mp4',
};

const PRIORITY = { removeparam: 1, csp: 1, block: 10, redirect: 11, allow: 30, important: 30 };

class Unsupported extends Error {}

function parseDomainList(value, sep = '|') {
  const inc = [], exc = [];
  for (let d of value.split(sep)) {
    d = d.trim().toLowerCase();
    if (!d) continue;
    const neg = d.startsWith('~');
    if (neg) d = d.slice(1);
    if (!validHost(d)) {
      if (!neg) throw new Unsupported('domain'); // entity / regex / IDN include: can't express
      continue;                                  // dropping an exclusion only narrows nothing
    }
    (neg ? exc : inc).push(d);
  }
  return { inc, exc };
}

// Returns { rule, regex, extra } or throws Unsupported.
function compileNetwork(line, ctx) {
  let s = line;
  const allow = s.startsWith('@@');
  if (allow) s = s.slice(2);

  // Hosts-file syntax (Peter Lowe etc.)
  const hostsMatch = /^(?:0\.0\.0\.0|127\.0\.0\.1)\s+([^\s#]+)/.exec(s);
  if (hostsMatch) {
    const h = hostsMatch[1].toLowerCase();
    if (!validHost(h) || h === 'localhost' || h === '0.0.0.0') throw new Unsupported('hosts');
    s = `||${h}^`;
  }

  // Split pattern / options
  let pattern = s, optStr = '';
  const dollar = s.lastIndexOf('$');
  if (dollar !== -1) {
    const isRegex = s.startsWith('/');
    const after = s.slice(dollar + 1);
    if ((!isRegex || dollar > s.lastIndexOf('/')) && /^~?[\w-]+(=|,|$)/.test(after)) {
      pattern = s.slice(0, dollar); optStr = after;
    }
  }

  const cond = {};
  const action = { type: allow ? 'allow' : 'block' };
  let priority = allow ? PRIORITY.allow : PRIORITY.block;
  let important = false, matchCase = false, types = [], negTypes = [];
  let kind = allow ? 'allow' : 'block';

  for (const rawOpt of (optStr ? splitUnescaped(optStr, ',') : [])) {
    const eq = rawOpt.indexOf('=');
    const name = (eq === -1 ? rawOpt : rawOpt.slice(0, eq)).trim().toLowerCase();
    const value = eq === -1 ? '' : rawOpt.slice(eq + 1).trim();
    const neg = name.startsWith('~');
    const base = neg ? name.slice(1) : name;

    if (TYPE_MAP[base]) { (neg ? negTypes : types).push(...TYPE_MAP[base]); continue; }
    switch (base) {
      case 'third-party': case '3p': case 'strict3p':
        cond.domainType = neg ? 'firstParty' : 'thirdParty'; break;
      case 'first-party': case '1p': case 'strict1p':
        cond.domainType = neg ? 'thirdParty' : 'firstParty'; break;
      case 'domain': case 'from': {
        const { inc, exc } = parseDomainList(value);
        if (inc.length) cond.initiatorDomains = inc;
        if (exc.length) cond.excludedInitiatorDomains = exc;
        break;
      }
      case 'to': {
        const { inc, exc } = parseDomainList(value);
        if (inc.length) cond.requestDomains = inc;
        if (exc.length) cond.excludedRequestDomains = exc;
        break;
      }
      case 'denyallow': { const d = parseDomainList(value).inc; if (d.length) cond.excludedRequestDomains = d; break; }
      case 'method': {
        const inc = [], exc = [];
        for (const m of value.toLowerCase().split('|')) (m.startsWith('~') ? exc : inc).push(m.replace('~', ''));
        if (inc.length) cond.requestMethods = inc;
        if (exc.length) cond.excludedRequestMethods = exc;
        break;
      }
      case 'match-case': matchCase = true; break;
      case 'important': important = true; break;
      case 'all': types.push(...ALL_TYPES); break;
      case '_': case '__': break;
      case 'redirect': case 'rewrite': {
        if (allow) throw new Unsupported('redirect-exception');
        const token = value.replace(/:\d+$/, '').replace(/^abp-resource:/, '');
        const file = REDIRECTS[token] || REDIRECTS[value.replace(/:\d+$/, '')];
        if (file) { kind = 'redirect'; ctx.redirect = file; }
        break; // unknown resource: keep as plain block
      }
      case 'removeparam': case 'queryprune': {
        if (allow || neg || value.startsWith('/') || value.startsWith('~') || /[|]/.test(value))
          throw new Unsupported('removeparam');
        kind = 'removeparam'; ctx.removeparam = value; break;
      }
      case 'csp': {
        if (allow || !value) throw new Unsupported('csp');
        kind = 'csp'; ctx.csp = value; break;
      }
      case 'generichide': case 'ghide': case 'elemhide': case 'ehide':
      case 'specifichide': case 'shide': {
        if (!allow) throw new Unsupported('hide-block');
        ctx.cosmeticOff = base[0] === 'g' ? 'generic' : base[0] === 's' ? 'specific' : 'all';
        break;
      }
      case 'badfilter': ctx.badfilter = true; break;
      case 'popup': case 'popunder': ctx.popup = true; break;
      default: throw new Unsupported(`opt:${base}`);
    }
  }

  // Hostname-only cosmetic exceptions: @@||example.com^$generichide
  if (ctx.cosmeticOff) {
    const m = /^\|\|([a-z0-9.-]+)\^?$/.exec(pattern);
    if (!m) throw new Unsupported('hide-pattern');
    return { cosmeticOff: { host: m[1], what: ctx.cosmeticOff } };
  }

  // Pattern
  let regex = null;
  if (pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
    regex = pattern.slice(1, -1);
    if (/\(\?[=!<]|\\[1-9]|\\[pP]\{/.test(regex) || !isAscii(regex)) throw new Unsupported('regex');
    try { new RegExp(regex); } catch { throw new Unsupported('regex'); }
  } else {
    if (!isAscii(pattern)) throw new Unsupported('non-ascii');
    if (pattern.startsWith('||*')) pattern = pattern.slice(2);
    if (pattern === '*' || pattern === '|' || pattern === '||') pattern = '';
    if (pattern) cond.urlFilter = pattern;
  }
  if (regex) cond.regexFilter = regex;

  // Popup filters can't be DNR rules: the background closes matching new tabs instead.
  if (ctx.popup) {
    if (!cond.urlFilter && !regex && !cond.initiatorDomains) throw new Unsupported('popup-too-broad');
    const p = { a: allow ? 1 : 0 };
    if (important) p.i = 1;
    const hm = cond.urlFilter && /^\|\|([a-z0-9.-]+)\^?$/.exec(cond.urlFilter);
    if (hm && validHost(hm[1])) p.h = hm[1];
    else if (regex) p.r = regex;
    else if (cond.urlFilter) p.r = abpToRegex(cond.urlFilter);
    if (matchCase) p.c = 1;
    if (cond.initiatorDomains) p.d = cond.initiatorDomains;
    if (cond.excludedInitiatorDomains) p.x = cond.excludedInitiatorDomains;
    if (cond.domainType) p.t = cond.domainType === 'thirdParty' ? 3 : 1;
    return { popup: p };
  }

  // A filter with no pattern and no scoping would match the whole web.
  if (!cond.urlFilter && !regex && !cond.initiatorDomains && !cond.requestDomains)
    throw new Unsupported('too-broad');

  if (cond.urlFilter || regex) cond.isUrlFilterCaseSensitive = matchCase;

  // Document-level allow: disable filtering for a whole page.
  const docAllow = allow && types.includes('main_frame');

  if (docAllow) {
    action.type = 'allowAllRequests';
    cond.resourceTypes = ['main_frame', 'sub_frame'];
  } else if (types.length) {
    cond.resourceTypes = [...new Set(types)];
  } else if (negTypes.length) {
    cond.excludedResourceTypes = [...new Set([...negTypes, 'main_frame'])];
  }

  if (kind === 'redirect') {
    action.type = 'redirect';
    action.redirect = { extensionPath: `/resources/${ctx.redirect}` };
    priority = PRIORITY.redirect;
    if (!cond.resourceTypes && !cond.excludedResourceTypes) {
      // Infer the request type from the replacement resource, as uBO does.
      const ext = ctx.redirect.split('.').pop();
      cond.resourceTypes = { js: ['script'], gif: ['image'], html: ['sub_frame'], css: ['stylesheet'],
        txt: ['xmlhttprequest', 'other'], json: ['xmlhttprequest'], mp4: ['media'] }[ext] || ['other'];
    }
  } else if (kind === 'removeparam') {
    action.type = 'redirect';
    action.redirect = ctx.removeparam
      ? { transform: { queryTransform: { removeParams: [ctx.removeparam] } } }
      : { transform: { query: '' } };
    priority = PRIORITY.removeparam;
    if (!cond.resourceTypes) cond.resourceTypes = ['main_frame', 'sub_frame', 'xmlhttprequest', 'image'];
    delete cond.excludedResourceTypes;
  } else if (kind === 'csp') {
    action.type = 'modifyHeaders';
    action.responseHeaders = [{ header: 'content-security-policy', operation: 'append', value: ctx.csp }];
    priority = PRIORITY.csp;
    if (!cond.resourceTypes) cond.resourceTypes = ['main_frame', 'sub_frame'];
    delete cond.excludedResourceTypes;
  }
  if (important) priority += PRIORITY.important;
  if (cond.resourceTypes && cond.resourceTypes.length === 0) throw new Unsupported('types');

  return { rule: { priority, action, condition: cond }, regex: !!regex, docAllow };
}

// ABP/uBO URL pattern -> JS RegExp source (used for popup filters, matched at runtime).
function abpToRegex(f) {
  let s = f, prefix = '', suffix = '';
  if (s.startsWith('||')) { prefix = '^[a-z][a-z0-9+.-]*://(?:[^/?#]*\\.)?'; s = s.slice(2); }
  else if (s.startsWith('|')) { prefix = '^'; s = s.slice(1); }
  if (s.endsWith('|')) { suffix = '$'; s = s.slice(0, -1); }
  const body = s.replace(/[.+?${}()[\]\\|]/g, '\\$&').replace(/\*/g, '.*').replace(/\^/g, '(?:[^\\w.%-]|$)');
  return prefix + body + suffix;
}

// Merge `||host^` rules with identical everything-else into one requestDomains rule.
function mergeHostRules(rules) {
  const groups = new Map(), out = [];
  for (const r of rules) {
    const m = r.condition.urlFilter && /^\|\|([a-z0-9.-]+)\^$/.exec(r.condition.urlFilter);
    if (!m || r.condition.requestDomains || !validHost(m[1])) { out.push(r); continue; }
    const { urlFilter, isUrlFilterCaseSensitive, ...rest } = r.condition;
    const key = JSON.stringify([r.priority, r.action, rest]);
    let g = groups.get(key);
    if (!g) { g = { priority: r.priority, action: r.action, condition: { ...rest, requestDomains: [] } }; groups.set(key, g); out.push(g); }
    g.condition.requestDomains.push(m[1]);
  }
  for (const g of groups.values()) g.condition.requestDomains = [...new Set(g.condition.requestDomains)].sort();
  return out;
}

// ---------------------------------------------------------------------------- cosmetic filters

const PROCEDURAL_RE = /:(?:has-text|-abp-contains|upward|nth-ancestor|xpath|matches-css(?:-before|-after)?|matches-attr|matches-path|matches-media|matches-prop|min-text-length|watch-attr|others|shadow|remove|remove-attr|remove-class|if|if-not|-abp-has)\(/;
const COSMETIC_SEP = /^(.*?)(#@?\??#|#@?\$\??#|#@?%#)(.*)$/;

function genericKey(sel) {
  const m = /^([.#])([\w-]+)(?=$|[\s.#:[>+~,])/.exec(sel);
  return m ? m[1] + m[2] : null;
}

function parseDomains(str) {
  const inc = [], exc = [];
  for (let d of str.split(',')) {
    d = d.trim().toLowerCase();
    if (!d) continue;
    const neg = d.startsWith('~');
    if (neg) d = d.slice(1);
    if (!validHost(d) && !validEntity(d)) continue;
    (neg ? exc : inc).push(d);
  }
  return { inc, exc };
}

function parseScriptletCall(body) {
  // body = "name, arg1, arg2"
  const parts = splitUnescaped(body, ',').map(a => a.trim());
  const rawName = parts.shift().replace(/\.js$/, '');
  const name = ALIASES[rawName] || rawName;
  const args = parts.map(a => {
    const q = a[0];
    if ((q === '"' || q === "'" || q === '`') && a.length > 1 && a.endsWith(q)) return a.slice(1, -1);
    return a;
  });
  while (args.length && args[args.length - 1] === '') args.pop();
  const trusted = rawName.startsWith('trusted-') || name.startsWith('trusted-') || TRUSTED_ONLY.has(name);
  return { name, args, trusted };
}

// Scriptlets that can inject arbitrary code or data: only accepted from trusted lists.
const TRUSTED_ONLY = new Set(['replace-node-text', 'trusted-set-constant', 'trusted-replace-argument', 'trusted-set-attr', 'trusted-set-cookie',
  'trusted-set-local-storage-item', 'trusted-replace-fetch-response', 'trusted-replace-xhr-response']);

// Library entries are object methods: "'name'(h, a) {...}" -> "function (h, a) {...}"
function asFunctionExpr(fn) {
  const src = fn.toString();
  return src.startsWith('function') ? src : 'function ' + src.slice(src.indexOf('('));
}

// ---------------------------------------------------------------------------- main

async function main() {
  const lists = JSON.parse(fs.readFileSync(path.join(ROOT, 'build', 'lists.json'), 'utf8'));
  const stats = { lists: {}, dropped: {}, builtAt: new Date().toISOString() };
  const drop = why => { stats.dropped[why] = (stats.dropped[why] || 0) + 1; };

  const badfilters = new Set();
  const perList = new Map(); // id -> [{key, rule, regex}]
  const regexRules = [];

  // cosmetic state. Core lists share one store; each regional list gets its own, so the
  // runtime can apply it only when that list is enabled.
  const genericUnhideAll = new Set();       // #@#sel with no domain: disable everywhere
  const cosmeticOff = { generic: new Set(), specific: new Set(), all: new Set() };
  const stores = new Map();                 // 'core' | list id -> store
  const storeFor = list => {
    const key = list.region ? list.id : 'core';
    let st = stores.get(key);
    if (!st) {
      const specific = new Map();           // host -> {hide:Set, unhide:Set, style:Set, proc:Set}
      st = { genericHide: new Set(), specific, hostEntry: h => {
        let e = specific.get(h);
        if (!e) { e = { hide: new Set(), unhide: new Set(), style: new Set(), proc: new Set() }; specific.set(h, e); }
        return e;
      } };
      stores.set(key, st);
    }
    return st;
  };
  const popupEntries = [];                  // {key, list, p}

  // scriptlets: name -> Map(argsKey -> {args, inc:Set, exc:Set})
  const scriptlets = new Map();
  const scriptletExceptions = new Map(); // host -> Set(name|argsKey or '*')
  const unsupportedScriptlets = {};

  for (const list of lists) {
    if (!list.enabled) continue;
    let lines = [];
    for (const url of list.urls) {
      try { lines.push(...await loadList(url)); }
      catch (e) { console.error(`! ${list.id}: ${e.message}`); }
    }
    const entries = [];
    let net = 0, cos = 0, js = 0, pop = 0;
    const { genericHide, hostEntry } = storeFor(list);

    for (const line of lines) {
      const cm = COSMETIC_SEP.exec(line);
      if (cm && !line.startsWith('@@') && !/^[|/]/.test(line)) {
        const [, domStr, sep, body] = cm;
        const exception = sep.includes('@');
        const { inc, exc } = parseDomains(domStr);
        if (domStr && !inc.length && !exc.length) { drop('cosmetic-domain'); continue; }

        if (sep.includes('%') || sep.includes('$')) { drop('adguard-syntax'); continue; }
        if (body.startsWith('^')) { drop('html-filter'); continue; }

        // Scriptlets
        if (body.startsWith('+js(') && body.endsWith(')')) {
          const inner = body.slice(4, -1);
          if (exception) {
            const key = inner.trim() === '' ? '*' : (() => { const c = parseScriptletCall(inner); return c.name + '|' + JSON.stringify(c.args); })();
            for (const h of inc.length ? inc : ['*']) {
              if (!scriptletExceptions.has(h)) scriptletExceptions.set(h, new Set());
              scriptletExceptions.get(h).add(key);
            }
            continue;
          }
          const { name, args, trusted } = parseScriptletCall(inner);
          if (!SCRIPTLETS[name]) { unsupportedScriptlets[name] = (unsupportedScriptlets[name] || 0) + 1; continue; }
          if (trusted && !list.trusted) { drop('untrusted-scriptlet'); continue; }
          if (!inc.length) { drop('generic-scriptlet'); continue; }
          if (!scriptlets.has(name)) scriptlets.set(name, new Map());
          const key = JSON.stringify(args);
          const m = scriptlets.get(name);
          if (!m.has(key)) m.set(key, { args, inc: new Set(), exc: new Set() });
          inc.forEach(h => m.get(key).inc.add(h));
          exc.forEach(h => m.get(key).exc.add(h));
          js++;
          continue;
        }

        // CSS
        let sel = body.trim();
        if (!sel || /[{}]/.test(sel.replace(/:style\(.*\)$/, '')) || sel.startsWith('+')) { drop('bad-selector'); continue; }
        if (sel.includes(':-abp-has(')) sel = sel.replaceAll(':-abp-has(', ':has(');
        const styleM = /^(.*?):style\((.*)\)$/.exec(sel);
        const procedural = PROCEDURAL_RE.test(sel) || (styleM && PROCEDURAL_RE.test(styleM[1]));

        if (!inc.length) {
          if (exception) { genericUnhideAll.add(sel); continue; }
          if (procedural || styleM) { drop('generic-procedural'); continue; }
          genericHide.add(sel);
          exc.forEach(h => hostEntry(h).unhide.add(sel));
          cos++;
          continue;
        }
        for (const h of inc) {
          const e = hostEntry(h);
          if (exception) { e.unhide.add(sel); continue; }
          if (procedural) e.proc.add(sel);
          else if (styleM) e.style.add(`${styleM[1]} { ${styleM[2]} }`);
          else e.hide.add(sel);
        }
        for (const h of exc) hostEntry(h).unhide.add(sel);
        if (!exception) cos++;
        continue;
      }

      // Network filter
      try {
        const ctx = {};
        const res = compileNetwork(line, ctx);
        if (res.cosmeticOff) { cosmeticOff[res.cosmeticOff.what].add(res.cosmeticOff.host); continue; }
        if (res.popup) {
          const key = line.replace(/(^|[$,])badfilter(?=,|$)/, '').replace(/[$,]$/, '');
          if (ctx.badfilter) badfilters.add(key); else { popupEntries.push({ key, list: list.id, p: res.popup }); pop++; }
          continue;
        }
        if (res.docAllow) {
          const m = /^\|\|([a-z0-9.-]+)\^/.exec(res.rule.condition.urlFilter || '');
          if (m) cosmeticOff.all.add(m[1]);
        }
        const key = line.replace(/(^|[$,])badfilter(?=,|$)/, '').replace(/[$,]$/, '');
        if (ctx.badfilter) { badfilters.add(key); continue; }
        entries.push({ key, rule: res.rule, regex: res.regex, list: list.id });
        net++;
      } catch (e) {
        if (e instanceof Unsupported) drop(e.message); else throw e;
      }
    }
    perList.set(list.id, entries);
    stats.lists[list.id] = { name: list.name, region: list.region || null, countries: list.countries || null, lines: lines.length,
      network: net, cosmetic: cos, scriptlets: js, popup: pop };
  }

  // ---- emit dist
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.cpSync(SRC, DIST, { recursive: true, filter: p => !p.includes(`${path.sep}scriptlets`) && !p.endsWith('extra.txt') });
  fs.mkdirSync(path.join(DIST, 'rulesets'), { recursive: true });
  fs.mkdirSync(path.join(DIST, 'cosmetic'), { recursive: true });
  fs.mkdirSync(path.join(DIST, 'scriptlets'), { recursive: true });

  // Network rulesets
  const ruleResources = [];
  for (const [id, entries] of perList) {
    let plain = [];
    for (const e of entries) {
      if (badfilters.has(e.key)) { drop('badfilter'); continue; }
      if (e.regex) regexRules.push({ list: id, rule: e.rule }); else plain.push(e.rule);
    }
    plain = mergeHostRules(plain);
    // Deduplicate identical rules
    const seen = new Set();
    plain = plain.filter(r => { const k = JSON.stringify(r); if (seen.has(k)) return false; seen.add(k); return true; });
    plain.forEach((r, i) => { r.id = i + 1; });
    fs.writeFileSync(path.join(DIST, 'rulesets', `${id}.json`), JSON.stringify(plain));
    // Regional rulesets start disabled; the background enables them by browser language.
    ruleResources.push({ id, enabled: !stats.lists[id].region, path: `rulesets/${id}.json` });
    stats.lists[id].dnrRules = plain.length;
  }
  // Regex rules: uBO lists first, they are best maintained. Runtime caps the count.
  fs.writeFileSync(path.join(DIST, 'rulesets', 'regex.json'), JSON.stringify(regexRules));
  stats.regexRules = regexRules.length;

  // Popup filters
  const popups = [];
  for (const e of popupEntries) {
    if (badfilters.has(e.key)) { drop('badfilter'); continue; }
    popups.push({ l: e.list, ...e.p });
  }
  fs.writeFileSync(path.join(DIST, 'rulesets', 'popup.json'), JSON.stringify(popups));
  stats.popupFilters = popups.length;

  // Cosmetic
  const unhideAll = genericUnhideAll;
  const emitStore = st => {
    const keyed = {}, high = [];
    for (const sel of st.genericHide) {
      if (unhideAll.has(sel)) continue;
      const k = genericKey(sel);
      if (k) (keyed[k] ||= []).push(sel); else high.push(sel);
    }
    const spec = {};
    for (const [h, e] of st.specific) {
      const o = {};
      const hide = [...e.hide].filter(x => !unhideAll.has(x));
      if (hide.length) o.h = hide;
      if (e.unhide.size) o.u = [...e.unhide];
      if (e.style.size) o.s = [...e.style];
      if (e.proc.size) o.p = [...e.proc];
      if (Object.keys(o).length) spec[h] = o;
    }
    return { generic: { keyed, high }, specific: spec };
  };
  fs.mkdirSync(path.join(DIST, 'cosmetic', 'regional'), { recursive: true });
  const cosmeticFiles = {};
  let specificOut = {}, coreGeneric = { keyed: {}, high: [] };
  for (const [key, st] of stores) {
    const out = emitStore(st);
    if (key === 'core') {
      specificOut = out.specific; coreGeneric = out.generic;
      fs.writeFileSync(path.join(DIST, 'cosmetic', 'generic.json'), JSON.stringify(out.generic));
      fs.writeFileSync(path.join(DIST, 'cosmetic', 'specific.json'), JSON.stringify(out.specific));
    } else {
      fs.writeFileSync(path.join(DIST, 'cosmetic', 'regional', `${key}.json`), JSON.stringify(out));
      cosmeticFiles[key] = `cosmetic/regional/${key}.json`;
    }
  }
  fs.writeFileSync(path.join(DIST, 'cosmetic', 'regional', 'index.json'), JSON.stringify(cosmeticFiles));
  fs.writeFileSync(path.join(DIST, 'cosmetic', 'off.json'), JSON.stringify({
    generic: [...cosmeticOff.generic], specific: [...cosmeticOff.specific], all: [...cosmeticOff.all],
  }));
  const proceduralHosts = Object.keys(specificOut).filter(h => specificOut[h].p);
  stats.cosmetic = { genericKeyed: Object.keys(coreGeneric.keyed).length, genericHigh: coreGeneric.high.length,
    specificHosts: Object.keys(specificOut).length, proceduralHosts: proceduralHosts.length,
    regionalStores: Object.keys(cosmeticFiles).length };

  // Scriptlets: one MAIN-world file per scriptlet, registered only on the hosts that use it.
  const scriptletIndex = [];
  const helperSrc = `(${helpers.toString()})()`;
  for (const [name, m] of scriptlets) {
    const entries = [];
    const hostIdx = {};      // host -> [entry indexes]
    const exclIdx = {};      // host -> [entry indexes]
    const matches = new Set();
    let entity = false;
    for (const { args, inc, exc } of m.values()) {
      const argKey = name + '|' + JSON.stringify(args);
      const i = entries.length;
      entries.push(args);
      for (const h of inc) {
        (hostIdx[h] ||= []).push(i);
        if (h.endsWith('.*')) entity = true; else matches.add(`*://*.${h}/*`);
      }
      for (const h of exc) (exclIdx[h] ||= []).push(i);
      for (const [h, keys] of scriptletExceptions) {
        if (keys.has('*') || keys.has(argKey)) (exclIdx[h] ||= []).push(i);
      }
    }
    const file = `scriptlets/${name}.js`;
    const src = `// SPDX-License-Identifier: GPL-3.0-or-later
// Generated by the Hushblock build. Scriptlet: ${name}
(function () {
  'use strict';
  const h = ${helperSrc};
  const fn = ${asFunctionExpr(SCRIPTLETS[name])};
  const ARGS = ${JSON.stringify(entries)};
  const HOSTS = ${JSON.stringify(hostIdx)};
  const EXCL = ${JSON.stringify(exclIdx)};
  const run = new Set(), skip = new Set();
  let host = location.hostname;
  if (!host) { try { host = new URL(document.referrer).hostname; } catch { host = ''; } }
  for (const cand of h.hostCandidates(host)) {
    (HOSTS[cand] || []).forEach(i => run.add(i));
    (EXCL[cand] || []).forEach(i => skip.add(i));
  }
  for (const i of run) {
    if (skip.has(i)) continue;
    try { fn(h, ...ARGS[i]); } catch (e) { /* scriptlet failure must never break the page */ }
  }
})();
`;
    fs.writeFileSync(path.join(DIST, file), src);
    scriptletIndex.push({ id: `sl-${name}`, file, matches: entity ? ['<all_urls>'] : [...matches].sort() });
  }
  fs.writeFileSync(path.join(DIST, 'scriptlets', 'index.json'), JSON.stringify(scriptletIndex));
  fs.writeFileSync(path.join(DIST, 'cosmetic', 'procedural-hosts.json'), JSON.stringify(proceduralHosts));
  stats.scriptlets = Object.fromEntries([...scriptlets].map(([n, m]) => [n, m.size]));
  stats.unsupportedScriptlets = unsupportedScriptlets;

  // Manifest
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
  manifest.declarative_net_request = { rule_resources: ruleResources };
  fs.writeFileSync(path.join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(DIST, 'stats.json'), JSON.stringify(stats, null, 2));

  // Swap the finished build in, so Chrome never reads a half-written dist/.
  const OLD = path.join(ROOT, 'dist.old');
  fs.rmSync(OLD, { recursive: true, force: true });
  if (fs.existsSync(FINAL)) fs.renameSync(FINAL, OLD);
  fs.renameSync(DIST, FINAL);
  fs.rmSync(OLD, { recursive: true, force: true });

  const totalRules = Object.values(stats.lists).reduce((a, l) => a + (l.dnrRules || 0), 0);
  console.log(JSON.stringify(stats.lists, null, 1));
  console.log(`static DNR rules: ${totalRules}, regex rules: ${regexRules.length}`);
  console.log('cosmetic:', stats.cosmetic);
  console.log('scriptlets:', Object.keys(stats.scriptlets).length, 'kinds,',
    Object.values(stats.scriptlets).reduce((a, b) => a + b, 0), 'unique calls');
  console.log('top unsupported scriptlets:', Object.entries(unsupportedScriptlets).sort((a, b) => b[1] - a[1]).slice(0, 12));
  console.log('top dropped:', Object.entries(stats.dropped).sort((a, b) => b[1] - a[1]).slice(0, 15));
}

main().catch(e => { console.error(e); process.exit(1); });
