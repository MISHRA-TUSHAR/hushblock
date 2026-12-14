// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Tests content/yt-main.js layers against mock YouTube payloads (Node, no browser).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;
globalThis.location = { pathname: '/watch', href: 'https://www.youtube.com/watch?v=a' };
const listeners = {};
const video = { duration: 0, currentTime: 0, loop: false };
globalThis.document = {
  addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
  querySelector: () => video,
};
globalThis.MutationObserver = class { constructor(fn) { this.fn = fn; } observe() {} };
globalThis.Node = class { appendChild(x) { return x; } };
globalThis.HTMLIFrameElement = class extends Node {
  getAttribute(n) { return this[n]; }
  get contentWindow() { return this._win; }
};
class FakeXHR {
  open(m, url) { this._url = url; this.readyState = 0; }
  send() { this.readyState = 4; }
  get response() { return this._body; }
  get responseText() { return this._body; }
}
globalThis.XMLHttpRequest = FakeXHR;
const ad = () => ({ adPlacements: [{ ad: 1 }], adSlots: [1], playerAds: [1], videoDetails: { videoId: 'v' },
  streamingData: { serverAbrStreamingUrl: 'https://x' } });
globalThis.fetch = async url => new Response(url.includes('/player') && url.includes('prefixed') ? ")]}'\n" + JSON.stringify(ad()) : JSON.stringify(ad()));

eval(fs.readFileSync(path.join(ROOT, 'src/content/yt-main.js'), 'utf8'));

let n = 0;
const ok = name => { n++; console.log('ok', name); };
const noAds = o => { for (const k of ['adPlacements', 'adSlots', 'playerAds']) assert.equal(o[k], undefined, k); assert.equal(o.videoDetails.videoId, 'v'); };

window.ytInitialPlayerResponse = ad();
noAds(window.ytInitialPlayerResponse); ok('ytInitialPlayerResponse stripped on assignment');

assert.ok(JSON.parse(JSON.stringify(ad())).adPlacements); ok('stealth: JSON.parse does not touch player data (uBO MV3 behaviour)');
assert.deepEqual(JSON.parse('{"a":1}'), { a: 1 }); ok('JSON.parse leaves other JSON alone');

const enforcement = () => ({ contents: {}, auxiliaryUi: { messageRenderers: { enforcementMessageViewModel: { title: 'Ad blockers are not allowed' } } },
  onResponseReceivedEndpoints: [{ openPopupAction: { popup: { bkaEnforcementMessageViewModel: {} } } }, { keep: 1 }] });
window.ytInitialData = enforcement();
assert.equal(window.ytInitialData.auxiliaryUi.messageRenderers.enforcementMessageViewModel, undefined);
ok('ytInitialData: enforcement popup stripped');
const savedFetch = globalThis.fetch;

noAds(await (await fetch('https://www.youtube.com/youtubei/v1/player?key=1')).json()); ok('fetch /youtubei/v1/player stripped');
const pre = await (await fetch('https://www.youtube.com/youtubei/v1/player?prefixed')).text();
assert.ok(pre.startsWith(")]}'\n")); noAds(JSON.parse(pre.slice(5))); ok("fetch )]}' prefixed response stripped, prefix kept");
assert.ok((await (await fetch('https://www.youtube.com/youtubei/v1/browse')).text()).includes('adPlacements')); ok('fetch other endpoints untouched');

const nextRes = await (await fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false')).json();
assert.equal(nextRes.adPlacements, undefined); ok('fetch /next: ads stripped');

const x = new XMLHttpRequest(); x.open('GET', 'https://www.youtube.com/watch?v=a&pbj=1'); x._body = JSON.stringify([{ playerResponse: ad() }]); x.send();
noAds(JSON.parse(x.responseText)[0].playerResponse); ok('XHR watch?v= response stripped');

const x2 = new XMLHttpRequest(); x2.open('POST', 'https://www.youtube.com/youtubei/v1/next'); x2._body = JSON.stringify(enforcement()); x2.send();
const r2 = JSON.parse(x2.responseText);
assert.equal(r2.auxiliaryUi.messageRenderers.enforcementMessageViewModel, undefined);
assert.equal(r2.onResponseReceivedEndpoints.length, 1); ok('XHR /next: enforcement popup stripped');

assert.equal(XMLHttpRequest, FakeXHR); ok('stealth: XMLHttpRequest not replaced/subclassed');
assert.ok(!Object.keys(window).some(k => /hushblock/i.test(k))); ok('stealth: no marker globals');

location.pathname = '/shorts/abc';
const shorts = JSON.parse(JSON.stringify({ entries: [{ command: { reelWatchEndpoint: { adClientParams: { isAd: true } } } }, { command: { reelWatchEndpoint: { videoId: 's' } } }] }));
assert.equal(shorts.entries.length, 1); assert.equal(shorts.entries[0].command.reelWatchEndpoint.videoId, 's'); ok('Shorts ad entries removed');
location.pathname = '/watch';

let called = false;
Promise.resolve().then(function onAbnormalityDetected() { called = true; });
await new Promise(r => setImmediate(r)); assert.equal(called, false); ok('onAbnormalityDetected callback neutralised');
let normal = false; await Promise.resolve().then(() => { normal = true; }); assert.ok(normal); ok('normal promise callbacks run');

const t0 = Date.now(); await new Promise(r => setTimeout(function () { r(); /* [native code] */ }, 17000)); 
assert.ok(Date.now() - t0 < 1000); ok('17 s [native code] timer fast-forwarded');

const iframe = new HTMLIFrameElement(); iframe.src = 'about:blank';
let frameNativeCalled = false;
iframe._win = { fetch: function fetch() { frameNativeCalled = true; } };
const viaFrame = await (await iframe.contentWindow.fetch.call(iframe._win, 'https://www.youtube.com/youtubei/v1/player?a=1')).json();
assert.equal(frameNativeCalled, false); assert.ok(!('adPlacements' in viaFrame));
ok('about:blank iframe fetch goes through the hook (receiver-safe)');
assert.equal(iframe.contentWindow, iframe._win); assert.equal(iframe.contentWindow.fetch, iframe.contentWindow.fetch); ok('iframe hooked once');
const other = new HTMLIFrameElement(); other.src = 'https://www.youtube.com/embed/x'; other._win = { fetch: 'own' };
assert.equal(other.contentWindow.fetch, 'own'); ok('real iframes keep their own fetch');
assert.equal(Node.prototype.appendChild.toString().includes('return x'), true); ok('appendChild left unhooked');

// SSAP: 2 ads (15 s + 30 s) stitched before 600 s of content.
window.yt = { config_: { EXPERIMENT_FLAGS: { html5_enable_ssap_entity_id: true } } };
const cues = [];
cues.push({ namespace: 'ssap', id: 'a1', start: 0, end: 15000 });
cues.push({ namespace: 'ssap', id: 'a2', start: 15000, end: 45000 });
cues.push({ namespace: 'ssap', id: 'c', start: 45000, end: 645000 });
video.duration = 645; video.currentTime = 2;
listeners.DOMContentLoaded.forEach(f => f());
assert.equal(video.currentTime, 45); ok('SSAP stitched ads skipped: seek to content start');
video.currentTime = 100; listeners.timeupdate.forEach(f => f());
assert.equal(video.currentTime, 100); ok('SSAP: no re-seek during content');
assert.equal([1, 2].push(3), 3); ok('Array.prototype.push still works');

console.log(`${n} youtube tests passed`);
