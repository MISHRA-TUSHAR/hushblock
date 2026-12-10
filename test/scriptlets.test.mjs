// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Behaviour tests for the scriptlet library and generated scriptlet files (Node, no browser).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;
globalThis.document = { currentScript: null, readyState: 'loading', referrer: '', addEventListener() {}, removeEventListener() {} };
globalThis.location = { hostname: 'www.youtube.com', pathname: '/watch', search: '' };

const { SCRIPTLETS, helpers } = await import('../src/scriptlets/library.mjs');
const h = helpers();
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('ok', name); };

await test('hostCandidates incl. entities', () => {
  const c = h.hostCandidates('www.google.co.uk');
  for (const x of ['www.google.co.uk', 'google.co.uk', 'co.uk', 'google.*', 'www.google.*', '*']) assert.ok(c.includes(x), x);
});

await test('toRegex literal / regex / bad', () => {
  assert.ok(h.toRegex('a.b').test('xa.by'));
  assert.ok(!h.toRegex('a.b').test('axb'));
  assert.ok(h.toRegex('/^ad\\d+$/').test('ad12'));
  assert.ok(!h.toRegex('/(/').test('('));
});

await test('prune with [] wildcard and needles', () => {
  const o = { playerResponse: { adPlacements: [1], x: 1 }, list: [{ ad: 1, k: 1 }, { ad: 2 }] };
  assert.ok(h.prune(o, ['playerResponse.adPlacements', 'list.[].ad'], []));
  assert.deepEqual(o, { playerResponse: { x: 1 }, list: [{ k: 1 }, {}] });
  assert.ok(!h.prune({ a: 1 }, ['a'], ['missing']));
});

await test('set-constant on nested chain set later', () => {
  SCRIPTLETS['set-constant'](h, 'cfg.ads.enabled', 'false');
  window.cfg = { ads: { enabled: true } };
  assert.equal(window.cfg.ads.enabled, false);
  window.cfg.ads.enabled = true;
  assert.equal(window.cfg.ads.enabled, false);
});

await test('abort-on-property-read throws', () => {
  window.adsbygoogle = [];
  SCRIPTLETS['abort-on-property-read'](h, 'adsbygoogle');
  assert.throws(() => window.adsbygoogle, ReferenceError);
});

await test('no-setTimeout-if blocks matching only', async () => {
  const orig = window.setTimeout;
  SCRIPTLETS['no-setTimeout-if'](h, 'adblock');
  let a = 0, b = 0;
  setTimeout(function adblockCheck() { a++; }, 1);
  setTimeout(function fine() { b++; }, 1);
  await new Promise(r => orig(r, 20));
  assert.equal(a, 0); assert.equal(b, 1);
  window.setTimeout = orig;
});

await test('generated YouTube json-prune-fetch-response strips ads end-to-end', async () => {
  const body = { adPlacements: [{ ad: 1 }], playerAds: [1], adSlots: [1], videoDetails: { videoId: 'x' } };
  globalThis.fetch = async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  eval(fs.readFileSync(path.join(ROOT, 'dist/scriptlets/json-prune-fetch-response.js'), 'utf8'));
  const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
  const j = await res.json();
  assert.equal(j.adPlacements, undefined);
  assert.equal(j.adSlots, undefined);
  assert.deepEqual(j.videoDetails, { videoId: 'x' });
  const other = await (await fetch('https://www.youtube.com/youtubei/v1/browse')).json();
  assert.ok(other.adPlacements, 'non-matching URL untouched');
});

await test('generated json-prune hooks JSON.parse on m.youtube.com', () => {
  location.hostname = 'm.youtube.com';
  eval(fs.readFileSync(path.join(ROOT, 'dist/scriptlets/json-prune.js'), 'utf8'));
  const o = JSON.parse('{"playerResponse":{"adPlacements":[1],"playerAds":[1],"v":1}}');
  assert.deepEqual(o.playerResponse, { v: 1 });
});

await test('[-] removes matching array elements (Shorts ads)', () => {
  const o = { entries: [{ command: { reelWatchEndpoint: { adClientParams: { isAd: true } } } }, { command: { reelWatchEndpoint: { v: 1 } } }] };
  assert.ok(h.prune(o, ['entries.[-].command.reelWatchEndpoint.adClientParams.isAd'], []));
  assert.equal(o.entries.length, 1);
  assert.equal(o.entries[0].command.reelWatchEndpoint.v, 1);
});

await test('json-prune-xhr-response via prototype proxy (no subclass)', () => {
  class X { open(m, u) { this.readyState = 0; } get responseText() { return this._b; } get response() { return this._b; } }
  window.XMLHttpRequest = X;
  SCRIPTLETS['json-prune-xhr-response'](h, 'adPlacements', '', 'propsToMatch', '/player');
  assert.equal(window.XMLHttpRequest, X);
  const x = new X(); x.open('GET', 'https://www.youtube.com/youtubei/v1/player'); x._b = '{"adPlacements":[1],"v":1}'; x.readyState = 4;
  assert.deepEqual(JSON.parse(x.responseText), { v: 1 });
  const y = new X(); y.open('GET', 'https://www.youtube.com/other'); y._b = '{"adPlacements":[1]}'; y.readyState = 4;
  assert.ok(y.responseText.includes('adPlacements'));
});

await test('scriptlets do not run on non-listed host', () => {
  location.hostname = 'example.org';
  const before = JSON.parse;
  eval(fs.readFileSync(path.join(ROOT, 'dist/scriptlets/json-prune.js'), 'utf8'));
  assert.equal(JSON.parse, before);
});

console.log(`${passed} tests passed`);
