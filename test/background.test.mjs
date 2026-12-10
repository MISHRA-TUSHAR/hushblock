// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Tests background.js logic (popup blocking, regional list selection, cosmetic merging)
// with a stubbed chrome API.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

// Any chrome.* call resolves to undefined; any event has a no-op addListener.
const stub = () => new Proxy(function () {}, {
  get: (t, k) => (k === 'then' ? undefined : k === 'addListener' ? () => {} : stub()),
  apply: () => Promise.resolve(undefined),
});
globalThis.chrome = stub();
globalThis.fetch = async () => new Response('{}');
await import(path.join(ROOT, 'src/background.js'));
const { popupVerdict, siteOf, defaultOn, mergeCosmetic } = globalThis.__hushblockTest;

let n = 0;
const ok = name => { n++; console.log('ok', name); };

// Compile a popup entry the way the background does.
const prep = list => list.map(e => ({ ...e, re: e.r ? new RegExp(e.r, e.c ? '' : 'i') : undefined }));

assert.equal(siteOf('a.b.example.co.uk'), 'example.co.uk');
assert.equal(siteOf('www.example.com'), 'example.com'); ok('siteOf approximates registrable domain');

const rules = prep([
  { l: 'x', a: 0, h: 'popads.net' },
  { l: 'x', a: 0, r: '^[a-z][a-z0-9+.-]*://(?:[^/?#]*\\.)?ads\\.example(?:[^\\w.%-]|$)', t: 3 },
  { l: 'x', a: 0, d: ['streamsite.to'] },                              // block every popup from this site
  { l: 'x', a: 1, h: 'login.partner.com', d: ['streamsite.to'] },     // ...except its login window
  { l: 'x', a: 1, h: 'popads.net', d: ['allowed-opener.com'] },
  { l: 'x', a: 0, i: 1, h: 'malware.bad' },
  { l: 'x', a: 1, h: 'malware.bad' },
]);
assert.equal(popupVerdict('https://c.popads.net/x', 'https://news.com/a', rules), true); ok('host rule closes popup');
assert.equal(popupVerdict('https://ads.example/y', 'https://site.com/', rules), true); ok('regex rule, third-party');
assert.equal(popupVerdict('https://ads.example/y', 'https://www.ads.example/', rules), false); ok('$third-party not applied first-party');
assert.equal(popupVerdict('https://anything.com/', 'https://streamsite.to/watch', rules), true); ok('domain-scoped rule blocks all popups from a site');
assert.equal(popupVerdict('https://login.partner.com/oauth', 'https://streamsite.to/watch', rules), false); ok('@@ exception keeps login popup');
assert.equal(popupVerdict('https://popads.net/', 'https://allowed-opener.com/', rules), false); ok('@@ exception by opener');
assert.equal(popupVerdict('https://malware.bad/', 'https://x.com/', rules), true); ok('$important beats @@');
assert.equal(popupVerdict('https://wikipedia.org/', 'https://news.com/', rules), false); ok('normal new tabs untouched');
assert.equal(popupVerdict('chrome://settings', 'https://news.com/', rules), false); ok('non-http URLs ignored');

// Real compiled list: every regex compiles and a well-known popup network is caught.
const real = prep(JSON.parse(fs.readFileSync(path.join(DIST, 'rulesets/popup.json'), 'utf8')));
assert.ok(real.length > 1000);
const hit = real.find(e => e.h && !e.d && !e.a && !e.t);
assert.ok(hit, 'a plain host popup rule exists');
assert.equal(popupVerdict(`https://${hit.h}/landing`, 'https://some-news-site.com/', real), true);
ok(`real lists: ${real.length} popup filters compile, ${hit.h} popup closed`);
assert.equal(popupVerdict('https://www.google.com/search?q=x', 'https://some-news-site.com/', real), false);
assert.equal(popupVerdict('https://github.com/login', 'https://some-news-site.com/', real), false);
ok('real lists: ordinary destinations (google, github) not closed');

const loc = (langs, countries = []) => ({ langs: new Set(langs), countries: new Set(countries) });
const indian = { region: ['hi', 'bn', 'ta'], countries: ['in', 'lk', 'np'] };
assert.equal(defaultOn({ region: null }, loc(['en'])), true); ok('core lists always on');
assert.equal(defaultOn(indian, loc(['hi'])), true); ok('regional list on by language (hi)');
assert.equal(defaultOn(indian, loc(['en'], ['in'])), true); ok('regional list on by country (en-IN)');
assert.equal(defaultOn(indian, loc(['en'], ['us'])), false); ok('regional list off elsewhere (en-US)');

const into = { keyed: { '.a': ['.a'] }, highCSS: ['x'], specific: { 'site.in': { h: ['.p'] } } };
mergeCosmetic(into, { generic: { keyed: { '.a': ['.a > b'], '.b': ['.b'] }, high: ['y'] }, specific: { 'site.in': { h: ['.q'], u: ['.r'] }, 'other.in': { h: ['.z'] } } });
assert.deepEqual(into.keyed['.a'], ['.a', '.a > b']);
assert.deepEqual(into.specific['site.in'], { h: ['.p', '.q'], u: ['.r'] });
assert.deepEqual(into.highCSS, ['x', 'y']); ok('regional cosmetic data merges into core');

console.log(`${n} background tests passed`);
