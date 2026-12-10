// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Neutered Google Tag Manager: fires queued eventCallbacks so sites don't hang.
(function () {
  'use strict';
  const noop = function () {};
  const w = window;
  w.ga = w.ga || noop;
  const dl = w.dataLayer;
  if (dl instanceof Object) {
    if (dl.hide instanceof Object && typeof dl.hide.end === 'function') { dl.hide.end(); dl.hide.end = noop; }
    if (typeof dl.push === 'function') {
      const cb = o => { if (o instanceof Object && typeof o.eventCallback === 'function') setTimeout(o.eventCallback, 1); };
      if (Array.isArray(dl)) dl.forEach(cb);
      dl.push = cb;
    }
  }
})();
