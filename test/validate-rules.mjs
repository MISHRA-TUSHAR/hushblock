// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Validates dist/ rulesets against Chrome's declarativeNetRequest constraints.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const TYPES = new Set(['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other']);
const ACTIONS = new Set(['block', 'redirect', 'allow', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests']);
const METHODS = new Set(['connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'other']);
const HOST = /^[a-z0-9]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9_-]*[a-z0-9])?)*$/;

function check(rule, isStatic) {
  const e = [];
  const c = rule.condition || {};
  if (!Number.isInteger(rule.id) || rule.id < 1) e.push('id');
  if (!Number.isInteger(rule.priority) || rule.priority < 1) e.push('priority');
  if (!ACTIONS.has(rule.action?.type)) e.push('action.type');
  if (c.urlFilter !== undefined) {
    if (!c.urlFilter || !/^[\x20-\x7e]+$/.test(c.urlFilter)) e.push('urlFilter ascii/empty');
    if (c.urlFilter.startsWith('||*')) e.push('urlFilter ||*');
  }
  if (c.regexFilter !== undefined) {
    if (isStatic) e.push('regex in static ruleset');
    if (c.urlFilter !== undefined) e.push('urlFilter+regexFilter');
  }
  for (const k of ['requestDomains', 'excludedRequestDomains', 'initiatorDomains', 'excludedInitiatorDomains']) {
    if (c[k] === undefined) continue;
    if (!Array.isArray(c[k]) || (c[k].length === 0 && !k.startsWith('excluded'))) e.push(`${k} empty`);
    if (c[k].length === 0) e.push(`${k} empty array`);
    for (const d of c[k]) if (!HOST.test(d)) e.push(`${k} bad "${d}"`);
  }
  if (c.resourceTypes && c.excludedResourceTypes) e.push('both resourceTypes');
  for (const k of ['resourceTypes', 'excludedResourceTypes']) {
    if (c[k] === undefined) continue;
    if (!c[k].length && k === 'resourceTypes') e.push('resourceTypes empty');
    for (const t of c[k]) if (!TYPES.has(t)) e.push(`${k} bad ${t}`);
  }
  for (const k of ['requestMethods', 'excludedRequestMethods']) {
    if (c[k] === undefined) continue;
    if (!c[k].length) e.push(`${k} empty`);
    for (const m of c[k]) if (!METHODS.has(m)) e.push(`${k} bad ${m}`);
  }
  if (c.domainType && !['firstParty', 'thirdParty'].includes(c.domainType)) e.push('domainType');
  if (c.isUrlFilterCaseSensitive !== undefined && c.urlFilter === undefined && c.regexFilter === undefined) e.push('caseSensitive without filter');
  if (rule.action?.type === 'allowAllRequests') {
    if (!c.resourceTypes || c.resourceTypes.some(t => t !== 'main_frame' && t !== 'sub_frame')) e.push('allowAllRequests types');
  }
  if (rule.action?.type === 'redirect') {
    const r = rule.action.redirect || {};
    if (r.extensionPath) {
      if (!r.extensionPath.startsWith('/') || !fs.existsSync(path.join(DIST, r.extensionPath))) e.push(`redirect missing ${r.extensionPath}`);
    } else if (r.transform) {
      const rp = r.transform.queryTransform?.removeParams;
      if (rp && (!rp.length || rp.some(p => !p))) e.push('removeParams empty');
      if (r.transform.query !== undefined && r.transform.query !== '' && !r.transform.query.startsWith('?')) e.push('query');
    } else e.push('redirect without target');
  }
  if (rule.action?.type === 'modifyHeaders') {
    const h = rule.action.responseHeaders || [];
    if (!h.length) e.push('modifyHeaders empty');
    for (const x of h) if (!x.header || (x.operation !== 'remove' && x.value === undefined)) e.push('header');
  }
  return e;
}

const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));
let total = 0, bad = 0;
for (const res of manifest.declarative_net_request.rule_resources) {
  const rules = JSON.parse(fs.readFileSync(path.join(DIST, res.path), 'utf8'));
  const ids = new Set();
  for (const r of rules) {
    total++;
    const errs = check(r, true);
    if (ids.has(r.id)) errs.push('duplicate id');
    ids.add(r.id);
    if (errs.length) { bad++; if (bad <= 15) console.log(res.id, JSON.stringify(r).slice(0, 160), '->', errs.join('; ')); }
  }
}
const lists = new Set(manifest.declarative_net_request.rule_resources.map(r => r.id));
const regex = JSON.parse(fs.readFileSync(path.join(DIST, 'rulesets/regex.json'), 'utf8'));
for (const { list, rule } of regex) {
  const errs = check({ ...rule, id: 1 }, false);
  if (!lists.has(list)) errs.push(`unknown list ${list}`);
  if (errs.length) { bad++; if (bad <= 15) console.log('regex', JSON.stringify(rule).slice(0, 160), '->', errs.join('; ')); }
}
// Popup filters: every entry needs a list, and a host, a valid regex or a domain scope.
const popups = JSON.parse(fs.readFileSync(path.join(DIST, 'rulesets/popup.json'), 'utf8'));
for (const p of popups) {
  const errs = [];
  if (!lists.has(p.l)) errs.push('unknown list');
  if (!p.h && !p.r && !p.d) errs.push('unscoped');
  if (p.h && !HOST.test(p.h)) errs.push('bad host');
  if (p.r) { try { new RegExp(p.r); } catch { errs.push('bad regex'); } }
  if (errs.length) { bad++; if (bad <= 15) console.log('popup', JSON.stringify(p).slice(0, 160), '->', errs.join('; ')); }
}
// Static rule budget: Chrome guarantees 30,000 enabled static rules per extension.
const enabledByDefault = manifest.declarative_net_request.rule_resources.filter(r => r.enabled)
  .reduce((a, r) => a + JSON.parse(fs.readFileSync(path.join(DIST, r.path), 'utf8')).length, 0);
if (enabledByDefault > 30000) { bad++; console.log(`default-enabled static rules ${enabledByDefault} exceed 30000`); }
console.log(`checked ${total} static + ${regex.length} regex rules + ${popups.length} popup filters, ${bad} invalid (default-enabled: ${enabledByDefault})`);
process.exit(bad ? 1 : 0);
