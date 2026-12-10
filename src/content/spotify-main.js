// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock: Spotify Web Player ad removal (MAIN world, document_start, open.spotify.com).
//
// The web player receives its play queue as a "state machine" ({states[], tracks[]}) from
//   - fetch() responses of spclient .../track-playback/v1/devices/<id>/state
//   - "replace_state" payloads on the dealer WebSocket
// Ads are ordinary entries in that queue (track uri contains ":ad:", content_type "AD").
// We rewrite the queue before the player sees it:
//   1. transitions (advance / skip_next) that lead into an ad are re-linked past it;
//   2. any ad still reachable (e.g. the current state, or the end of the known queue)
//      is set to start at its own end, so it finishes immediately.
// Layer 2 of the defence is a DNR redirect of ad media to a 1 s silent clip (extra.txt);
// layer 3 is content/spotify.js, which mutes the tab if an ad still shows.
(() => {
  'use strict';

  const isAdTrack = t => !!t && (
    (t.metadata && typeof t.metadata.uri === 'string' && t.metadata.uri.includes(':ad:')) ||
    t.content_type === 'AD'
  );

  function shorten(state, track) {
    const d = Number(track && track.metadata && track.metadata.duration);
    if (!d) return false;
    state.disallow_seeking = false;
    state.restrictions = {};
    state.initial_playback_position = d;
    state.position_offset = d;
    return true;
  }

  function rewriteStateMachine(sm) {
    if (!sm || !Array.isArray(sm.states) || !Array.isArray(sm.tracks)) return false;
    const { states, tracks } = sm;
    const ads = new Set();
    states.forEach((s, i) => { if (s && isAdTrack(tracks[s.track])) ads.add(i); });
    if (!ads.size) return false;

    // Follow a transition chain past consecutive ads. null if the queue ends in an ad.
    const pastAds = (ref, name) => {
      const seen = new Set();
      let cur = ref;
      while (cur && ads.has(cur.state_index)) {
        if (seen.has(cur.state_index)) return null;
        seen.add(cur.state_index);
        const t = states[cur.state_index].transitions;
        cur = t && t[name];
      }
      return cur || null;
    };

    for (let i = 0; i < states.length; i++) {
      if (ads.has(i) || !states[i]) continue;
      const tr = states[i].transitions;
      if (!tr) continue;
      for (const name of ['advance', 'skip_next']) {
        if (tr[name] && ads.has(tr[name].state_index)) {
          const target = pastAds(tr[name], name);
          if (target) tr[name] = target;
        }
      }
    }
    for (const i of ads) shorten(states[i], tracks[states[i].track]);
    return true;
  }

  // Rewrites any state machine found in a parsed message/response. Returns true if changed.
  function rewriteAny(data) {
    if (!data || typeof data !== 'object') return false;
    let changed = false;
    if (data.state_machine) changed = rewriteStateMachine(data.state_machine) || changed;
    if (Array.isArray(data.payloads)) {
      for (const p of data.payloads) if (p && p.state_machine) changed = rewriteStateMachine(p.state_machine) || changed;
    }
    return changed;
  }

  // ---------------------------------------------------------------- fetch

  const STATE_URL = /\/track-playback\/v\d+\/devices/;
  window.fetch = new Proxy(window.fetch, {
    apply(target, self, args) {
      const p = Reflect.apply(target, self, args);
      let url = '';
      try { url = args[0] instanceof Request ? args[0].url : String(args[0]); } catch { /* */ }
      if (!STATE_URL.test(url)) return p;
      return p.then(res => res.clone().json().then(data => {
        if (!rewriteAny(data)) return res;
        const out = new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers: res.headers });
        try { Object.defineProperty(out, 'url', { value: res.url }); } catch { /* */ }
        return out;
      }).catch(() => res));
    },
  });

  // ---------------------------------------------------------------- WebSocket (dealer)

  const WS = window.WebSocket;
  if (!WS) return;
  const rewritten = new WeakMap(); // original event -> event to deliver

  function deliverable(ev) {
    if (rewritten.has(ev)) return rewritten.get(ev);
    let out = ev;
    if (typeof ev.data === 'string' && ev.data.includes('state_machine')) {
      try {
        const data = JSON.parse(ev.data);
        if (rewriteAny(data)) {
          out = new MessageEvent('message', { data: JSON.stringify(data), origin: ev.origin, lastEventId: ev.lastEventId });
        }
      } catch { /* not JSON */ }
    }
    rewritten.set(ev, out);
    return out;
  }

  const wrapped = new WeakMap(); // listener -> wrapper
  const wrap = fn => {
    if (!fn || (typeof fn !== 'function' && typeof fn.handleEvent !== 'function')) return fn;
    let w = wrapped.get(fn);
    if (!w) {
      w = function (ev) {
        const e = ev && ev.type === 'message' ? deliverable(ev) : ev;
        return typeof fn === 'function' ? fn.call(this, e) : fn.handleEvent(e);
      };
      wrapped.set(fn, w);
    }
    return w;
  };

  const proto = WS.prototype;
  proto.addEventListener = new Proxy(proto.addEventListener, {
    apply(t, self, args) { if (args[0] === 'message') args[1] = wrap(args[1]); return Reflect.apply(t, self, args); },
  });
  proto.removeEventListener = new Proxy(proto.removeEventListener, {
    apply(t, self, args) { if (args[0] === 'message' && wrapped.has(args[1])) args[1] = wrapped.get(args[1]); return Reflect.apply(t, self, args); },
  });
  const desc = Object.getOwnPropertyDescriptor(proto, 'onmessage');
  if (desc && desc.set) {
    const originals = new WeakMap();
    Object.defineProperty(proto, 'onmessage', {
      configurable: true, enumerable: desc.enumerable,
      get() { return originals.has(this) ? originals.get(this) : desc.get.call(this); },
      set(fn) { originals.set(this, fn); desc.set.call(this, wrap(fn)); },
    });
  }
})();
