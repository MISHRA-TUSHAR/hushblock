// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Neutered Google Analytics: keeps site callbacks working without tracking.
(function () {
  'use strict';
  const noop = function () {};
  const Tracker = function () {};
  Tracker.prototype.get = noop; Tracker.prototype.set = noop; Tracker.prototype.send = noop;
  const w = window;
  const name = w.GoogleAnalyticsObject || 'ga';
  const queue = w[name];
  const ga = function (...args) {
    if (!args.length) return;
    const last = args[args.length - 1];
    let cb;
    if (last instanceof Object && typeof last.hitCallback === 'function') cb = last.hitCallback;
    else if (typeof last === 'function') cb = () => last(ga.create());
    else { const i = args.indexOf('hitCallback'); if (i !== -1 && typeof args[i + 1] === 'function') cb = args[i + 1]; }
    if (cb) { try { cb(); } catch (e) { /* ignore */ } }
  };
  ga.create = () => new Tracker();
  ga.getByName = () => null;
  ga.getAll = () => [new Tracker()];
  ga.remove = noop;
  ga.loaded = true;
  w[name] = ga;
  const dl = w.dataLayer;
  if (dl instanceof Object) {
    if (dl.hide instanceof Object && typeof dl.hide.end === 'function') { dl.hide.end(); dl.hide.end = noop; }
    if (typeof dl.push === 'function') {
      const cb = o => { if (o instanceof Object && typeof o.eventCallback === 'function') setTimeout(o.eventCallback, 1); };
      if (Array.isArray(dl)) dl.forEach(cb);
      dl.push = cb;
    }
  }
  if (typeof queue === 'function' && Array.isArray(queue.q)) {
    const q = queue.q.slice(); queue.q.length = 0;
    for (const entry of q) ga(...entry);
  }
})();
