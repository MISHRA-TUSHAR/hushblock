// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Tests content/spotify-main.js against mock Spotify play-queue payloads (fetch + WebSocket).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;

// Mock queue: song A -> ad 1 -> ad 2 -> song B, plus an ad at the end of the queue.
const track = (uri, name, duration = 30000, content_type = 'MUSIC') => ({ metadata: { uri, name, duration }, content_type });
const mkState = (id, track, next) => ({ state_id: id, track, transitions: next === null ? {} : {
  advance: { state_index: next, state_id: 's' + next }, skip_next: { state_index: next, state_id: 's' + next } } });
const queue = () => ({ state_machine: {
  state_machine_id: 'm1',
  tracks: [track('spotify:track:A', 'A'), track('spotify:ad:1', 'Ad1', 15000, 'AD'), track('spotify:ad:2', 'Ad2', 30000), track('spotify:track:B', 'B'), track('spotify:ad:3', 'Ad3', 20000)],
  states: [mkState('s0', 0, 1), mkState('s1', 1, 2), mkState('s2', 2, 3), mkState('s3', 3, 4), mkState('s4', 4, null)],
}, updated_state_ref: { state_index: 0 } });

// Fake fetch + WebSocket installed before the script runs (as at document_start).
globalThis.fetch = async (url) => new Response(JSON.stringify(url.includes('/track-playback/') ? queue() : { other: queue().state_machine }));
class FakeWS extends EventTarget {
  #h = null;
  get onmessage() { return this.#h; }
  set onmessage(fn) { if (this.#h) this.removeEventListener('message', this.#h); this.#h = fn; if (fn) this.addEventListener('message', fn); }
  emit(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
}
// EventTarget methods live on EventTarget.prototype; give FakeWS its own copies like a real WebSocket.
FakeWS.prototype.addEventListener = EventTarget.prototype.addEventListener;
FakeWS.prototype.removeEventListener = EventTarget.prototype.removeEventListener;
globalThis.WebSocket = FakeWS;

eval(fs.readFileSync(path.join(ROOT, 'src/content/spotify-main.js'), 'utf8'));

const check = sm => {
  const st = sm.states;
  assert.equal(st[0].transitions.advance.state_index, 3, 'song A advances straight to song B');
  assert.equal(st[0].transitions.skip_next.state_index, 3, 'skip from A also lands on B');
  assert.equal(st[1].initial_playback_position, 15000, 'ad 1 starts at its end');
  assert.equal(st[2].initial_playback_position, 30000, 'ad 2 (uri :ad:) starts at its end');
  assert.equal(st[4].initial_playback_position, 20000, 'trailing ad starts at its end');
  assert.equal(st[3].transitions.advance.state_index, 4, 'B -> trailing ad kept (no later song), but ad is shortened');
  assert.equal(st[3].initial_playback_position, undefined, 'songs untouched');
};

let n = 0;
const res = await fetch('https://spclient.wg.spotify.com/track-playback/v1/devices/abc/state', { method: 'PUT' });
check((await res.json()).state_machine); n++; console.log('ok fetch state response rewritten');

const other = await (await fetch('https://spclient.wg.spotify.com/other')).json();
assert.equal(other.other.states[0].transitions.advance.state_index, 1); n++; console.log('ok non-playback fetch untouched');

const ws = new FakeWS();
let got1, got2;
ws.addEventListener('message', ev => { got1 = JSON.parse(ev.data); });
ws.onmessage = ev => { got2 = JSON.parse(ev.data); };
ws.emit(JSON.stringify({ payloads: [{ type: 'replace_state', ...queue() }] }));
check(got1.payloads[0].state_machine); check(got2.payloads[0].state_machine);
n++; console.log('ok dealer WebSocket replace_state rewritten (addEventListener + onmessage)');

ws.emit('{"payloads":[{"type":"ping"}]}');
assert.deepEqual(got1, { payloads: [{ type: 'ping' }] }); n++; console.log('ok unrelated WS messages pass through');

assert.ok(String(fetch).includes('[native code]') || typeof fetch === 'function'); n++;
console.log(`${n} spotify tests passed`);
