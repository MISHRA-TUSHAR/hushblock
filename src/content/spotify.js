// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Spotify web player: detect audio ads and ask the background worker to mute the tab.
let lastAd = null;

function isAd() {
  if (document.querySelector('[data-testid="context-item-info-ad-title"], [data-testid="ad-link"], [data-testid="ad-type-indicator"]')) return true;
  const widget = document.querySelector('[data-testid="now-playing-widget"]');
  if (widget) {
    const label = (widget.getAttribute('aria-label') || '').toLowerCase();
    if (label.includes('advertisement')) return true;
    // Ads link to the advertiser's site; songs, episodes and chapters link within Spotify.
    const link = widget.querySelector('a[href]');
    if (link) {
      try { if (new URL(link.href, location.href).hostname.split('.').slice(-2).join('.') !== 'spotify.com') return true; } catch { /* */ }
    }
  }
  return false;
}

setInterval(() => {
  const ad = isAd();
  if (ad !== lastAd) {
    lastAd = ad;
    chrome.runtime.sendMessage({ type: 'ad-state', ad }).catch(() => {});
  }
  if (ad) document.querySelectorAll('[data-testid="control-button-skip-forward"]:not([disabled])').forEach(b => b.click());
}, 500);
