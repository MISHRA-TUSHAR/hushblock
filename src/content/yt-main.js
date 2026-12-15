// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock: YouTube ad removal (MAIN world, document_start, all YouTube frames).
//
// Stealth rules (YouTube actively looks for ad blockers):
//   - no globals or markers visible to the page;
//   - every patched function is a Proxy of the native one, so toString() still says
//     "[native code]"; no subclassing of XMLHttpRequest;
//   - no generic JSON.parse pruning of player responses (uBO avoids it on Chromium MV3
//     too). Player responses are cleaned at the network layer only.
//
// Layers:
//   1. Strip adPlacements / adSlots / playerAds from player responses (fetch + XHR) and
//      from the initial ytInitialPlayerResponse.
//   2. Shorts: drop feed entries flagged as ads.
//   3. Server-side inserted ads (SSAP): seek straight to the content segment.
//   4. Anti-adblock: remove the "Ad blockers are not allowed" enforcement message from
//      responses and initial data, neutralise onAbnormalityDetected, and fast-forward
//      the 17 s detection timer.
//   5. about:blank iframes get our hooked fetch (via the contentWindow getter).
// content/yt-skip.js is the DOM fallback (skips ads, removes the popup, resumes video).
(() => {
  'use strict';
  const safely = fn => { try { fn(); } catch (e) { /* never break YouTube */ } };
  const AD_KEYS = ['adPlacements', 'adSlots', 'playerAds', 'legacyImportant'];
  const ENFORCEMENT = /enforcementMessageViewModel|adBlockMessageViewModel/i;

  // ------------------------------------------------------------ cleaners

  function stripAds(o, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 20) return false;
    let changed = false;
    if (Array.isArray(o)) {
      for (const x of o) changed = stripAds(x, depth + 1) || changed;
      return changed;
    }
    for (const k of AD_KEYS) if (k in o) { delete o[k]; changed = true; }
    for (const v of Object.values(o)) {
      if (v && typeof v === 'object') changed = stripAds(v, depth + 1) || changed;
    }
    return changed;
  }

  function stripShorts(o) {
    if (!o || !Array.isArray(o.entries)) return false;
    const before = o.entries.length;
    o.entries = o.entries.filter(e => !(e && e.command && e.command.reelWatchEndpoint &&
      e.command.reelWatchEndpoint.adClientParams && e.command.reelWatchEndpoint.adClientParams.isAd));
    return o.entries.length !== before;
  }

  // True if an enforcement message sits within the first few levels of o.
  function holdsEnforcement(o, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 6) return false;
    for (const k of Object.keys(o)) {
      if (ENFORCEMENT.test(k) || holdsEnforcement(o[k], depth + 1)) return true;
    }
    return false;
  }

  // Remove enforcement popups anywhere in a response. An array entry (an action/command)
  // that carries a popup is removed whole, so no empty popup action is left behind;
  // elsewhere the popup key itself is deleted.
  function stripEnforcement(o, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 60) return false;
    let changed = false;
    if (Array.isArray(o)) {
      for (let i = o.length - 1; i >= 0; i--) {
        if (holdsEnforcement(o[i])) { o.splice(i, 1); changed = true; }
        else changed = stripEnforcement(o[i], depth + 1) || changed;
      }
      return changed;
    }
    for (const k of Object.keys(o)) {
      if (ENFORCEMENT.test(k)) { delete o[k]; changed = true; continue; }
      const v = o[k];
      if (v && typeof v === 'object') changed = stripEnforcement(v, depth + 1) || changed;
    }
    return changed;
  }

  function clean(o, opts) {
    let changed = false;
    if (opts.ads) changed = stripAds(o) || changed;
    if (opts.shorts) changed = stripShorts(o) || changed;
    if (opts.enforcement) changed = stripEnforcement(o) || changed;
    return changed;
  }

  // Which cleaners apply to a URL. null = leave it alone.
  const PLAYER_URL = /\/youtubei\/v1\/(?:player|music\/)|play(?:list\?list=|back)|watch\?[tv]=|get_watch\?/;
  const REEL_URL = /\/youtubei\/v1\/reel\//;
  function cleanersFor(url) {
    if (/get_drm_license/.test(url)) return null;
    const yti = url.includes('/youtubei/v1/');
    const ads = PLAYER_URL.test(url) || /\/youtubei\/v1\/next/.test(url);
    if (!yti && !ads) return null;
    return { ads, shorts: REEL_URL.test(url), enforcement: true };
  }

  // Quick text test so we only parse responses that can contain something to remove.
  const worthParsing = text => /adPlacements|adSlots|playerAds|legacyImportant|nforcementMessage|adBlockMessage|isAd|adType/.test(text);

  // ------------------------------------------------------------ 1/4. initial page data

  safely(() => {
    const hook = (name, opts) => {
      let value = window[name];
      if (value && typeof value === 'object') clean(value, opts);
      Object.defineProperty(window, name, {
        configurable: true,
        get() { return value; },
        set(v) { if (v && typeof v === 'object') safely(() => clean(v, opts)); value = v; },
      });
    };
    hook('ytInitialPlayerResponse', { ads: true, enforcement: true });
    hook('ytInitialData', { enforcement: true });
  });

  // ------------------------------------------------------------ 2. Shorts (JSON.parse, Shorts pages only)

  safely(() => {
    JSON.parse = new Proxy(JSON.parse, {
      apply(t, self, args) {
        const o = Reflect.apply(t, self, args);
        if (o && typeof o === 'object' && location.pathname.startsWith('/shorts/')) safely(() => stripShorts(o));
        return o;
      },
    });
  });

  // ------------------------------------------------------------ 1/4. fetch

  safely(() => {
    window.fetch = new Proxy(window.fetch, {
      apply(t, self, args) {
        const p = Reflect.apply(t, self, args);
        let url = '';
        try { url = args[0] instanceof Request ? args[0].url : String(args[0]); } catch { /* */ }
        const opts = cleanersFor(url);
        if (!opts) return p;
        return p.then(res => res.clone().text().then(text => {
          if (!worthParsing(text)) return res;
          const prefix = text.startsWith(")]}'") ? text.slice(0, text.indexOf('\n') + 1) : '';
          const data = JSON.parse(text.slice(prefix.length));
          if (!clean(data, opts)) return res;
          const out = new Response(prefix + JSON.stringify(data), { status: res.status, statusText: res.statusText, headers: res.headers });
          try { Object.defineProperty(out, 'url', { value: res.url }); Object.defineProperty(out, 'type', { value: res.type }); } catch { /* */ }
          return out;
        }).catch(() => res));
      },
    });
  });

  // ------------------------------------------------------------ 1/4. XHR (prototype proxies, no subclass)

  safely(() => {
    const XHR = window.XMLHttpRequest;
    if (!XHR) return;
    const proto = XHR.prototype;
    const opened = new WeakMap(); // xhr -> cleaner opts
    const cache = new WeakMap();  // xhr -> {raw, out}

    proto.open = new Proxy(proto.open, {
      apply(t, self, args) {
        const opts = cleanersFor(String(args[1]));
        if (opts) opened.set(self, opts); else opened.delete(self);
        cache.delete(self);
        return Reflect.apply(t, self, args);
      },
    });

    const rewrite = (xhr, raw) => {
      const opts = opened.get(xhr);
      if (!opts || xhr.readyState !== 4 || raw == null) return raw;
      const c = cache.get(xhr);
      if (c && c.raw === raw) return c.out;
      let out = raw;
      try {
        if (typeof raw === 'string') {
          if (worthParsing(raw)) {
            const prefix = raw.startsWith(")]}'") ? raw.slice(0, raw.indexOf('\n') + 1) : '';
            const data = JSON.parse(raw.slice(prefix.length));
            if (clean(data, opts)) out = prefix + JSON.stringify(data);
          }
        } else if (typeof raw === 'object' && !(raw instanceof ArrayBuffer) && !(raw instanceof Blob)) {
          clean(raw, opts);
        }
      } catch { /* not JSON */ }
      cache.set(xhr, { raw, out });
      return out;
    };

    for (const prop of ['response', 'responseText']) {
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || !desc.get) continue;
      Object.defineProperty(proto, prop, {
        ...desc,
        get: new Proxy(desc.get, { apply(t, self, args) { return rewrite(self, Reflect.apply(t, self, args)); } }),
      });
    }
  });

  // ------------------------------------------------------------ 4. anti-adblock

  safely(() => {
    Promise.prototype.then = new Proxy(Promise.prototype.then, {
      apply(t, self, args) {
        if (typeof args[0] === 'function') {
          let src = '';
          try { src = Function.prototype.toString.call(args[0]); } catch { /* */ }
          if (src.includes('onAbnormalityDetected')) args[0] = function () {};
        }
        return Reflect.apply(t, self, args);
      },
    });
  });

  safely(() => {
    window.setTimeout = new Proxy(window.setTimeout, {
      apply(t, self, args) {
        if (args[1] === 17000 && typeof args[0] === 'function') {
          let src = '';
          try { src = Function.prototype.toString.call(args[0]); } catch { /* */ }
          if (src.includes('[native code]')) args[1] = 17;
        }
        return Reflect.apply(t, self, args);
      },
    });
  });

  // ------------------------------------------------------------ 5. about:blank iframes

  // Hooked on the contentWindow getter, not appendChild: YouTube must read contentWindow to
  // borrow a clean fetch, and a hook on the insertion path would sit on the stack when Chrome
  // blocks scripts in YouTube's own sandboxed about:blank frames, so the warning would
  // be attributed to this file.
  safely(() => {
    const proto = HTMLIFrameElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'contentWindow');
    if (!desc || !desc.get) return;
    const done = new WeakSet();
    Object.defineProperty(proto, 'contentWindow', {
      ...desc,
      get: new Proxy(desc.get, {
        apply(t, self, args) {
          const w = Reflect.apply(t, self, args);
          if (w && !done.has(w)) {
            try {
              const src = self.getAttribute('src');
              if (!src || src === 'about:blank') {
                // Proxy the frame's own native fetch (so toString stays native) and call
                // our hooked top-level fetch with the top window as receiver: a native fetch
                // called with another realm's window can throw "Illegal invocation".
                const top = window.fetch;
                w.fetch = new Proxy(w.fetch, { apply: (t, self, args) => Reflect.apply(top, window, args) });
                w.Request = window.Request;
              }
              done.add(w);
            } catch { /* cross-origin or opaque sandbox */ }
          }
          return w;
        },
      }),
    });
  });

  // ------------------------------------------------------------ 3. server-side inserted ads

  safely(() => {
    let segments = [], ids = new Set(), collecting = false, lastSeekKey = '';
    const flags = () => (window.yt && window.yt.config_ && window.yt.config_.EXPERIMENT_FLAGS) || {};

    const push = Array.prototype.push;
    Array.prototype.push = new Proxy(push, {
      apply(t, self, args) {
        const s = args[0];
        if (s && typeof s === 'object' && s.namespace === 'ssap' && typeof s.start === 'number' && s.end && s.id && s !== window) {
          if (s.start === 0 && !ids.has(s.id)) { segments = []; ids = new Set(); collecting = true; }
          if (collecting && !ids.has(s.id)) { push.call(segments, s); ids.add(s.id); }
        }
        return Reflect.apply(t, self, args);
      },
    });

    const check = () => {
      // Turn off YouTube's own ad-block popup support flag when the config appears.
      const pc = window.yt && window.yt.config_ && window.yt.config_.openPopupConfig;
      if (pc && pc.supportedPopups && pc.supportedPopups.adBlockMessageViewModel) pc.supportedPopups.adBlockMessageViewModel = false;

      if (!segments.length || !flags().html5_enable_ssap_entity_id) return;
      const video = document.querySelector('#movie_player video, video');
      if (!video || !Number.isFinite(video.duration)) return;
      const last = segments[segments.length - 1];
      const key = [...ids].join(',');
      if (Math.round(video.duration) !== Math.round(last.end / 1000)) return;
      const contentStart = last.start / 1000;
      if (video.currentTime < contentStart && (video.loop || lastSeekKey !== key)) {
        video.currentTime = contentStart;
        lastSeekKey = key;
        collecting = false;
      }
    };

    let href = location.href;
    const onChange = () => {
      if (href !== location.href) { href = location.href; segments = []; ids = new Set(); collecting = false; }
      safely(check);
    };
    document.addEventListener('DOMContentLoaded', () => {
      onChange();
      new MutationObserver(onChange).observe(document, { childList: true, subtree: true });
    });
    document.addEventListener('timeupdate', onChange, true);
  });
})();
