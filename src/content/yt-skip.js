// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Hushblock contributors
// Hushblock: YouTube DOM fallback (isolated world, document_idle).
// 1. If an ad still plays: mute it, jump to its end, click Skip. Restore volume/speed after.
// 2. If the "Ad blockers are not allowed" popup still renders: remove it, its backdrop and
//    the scroll lock, then resume the video it paused.
let weMuted = false;
let weSped = false;

function skipAds() {
  const player = document.querySelector('#movie_player');
  const video = player && player.querySelector('video');
  const adShowing = player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'));

  if (adShowing && video) {
    if (!video.muted) { video.muted = true; weMuted = true; }
    if (video.playbackRate !== 16) { video.playbackRate = 16; weSped = true; }
    if (isFinite(video.duration) && video.duration > 0) video.currentTime = video.duration;
  } else if (video) {
    if (weMuted) { video.muted = false; weMuted = false; }
    if (weSped) { video.playbackRate = 1; weSped = false; }
  }

  document.querySelectorAll(
    '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-overlay-close-button'
  ).forEach(b => b.click());
}

function removeEnforcementPopup() {
  const msg = document.querySelector('ytd-enforcement-message-view-model');
  if (!msg) return;
  const dialog = msg.closest('tp-yt-paper-dialog') || msg;
  dialog.remove();
  document.querySelectorAll('tp-yt-iron-overlay-backdrop').forEach(b => {
    b.classList.remove('opened');
    b.style.setProperty('display', 'none', 'important');
  });
  if (document.body) document.body.style.removeProperty('overflow');
  document.documentElement.style.removeProperty('overflow');
  const video = document.querySelector('#movie_player video');
  if (video && video.paused && !video.ended) video.play().catch(() => {});
}

setInterval(() => { skipAds(); removeEnforcementPopup(); }, 300);
new MutationObserver(removeEnforcementPopup).observe(document.documentElement, { childList: true, subtree: true });

// YouTube Music audio-ad skip (runs only on music.youtube.com).
// Detects ad-playing state via multiple signals and clicks Next.
if (location.hostname === 'music.youtube.com') {
  let ytmMutedByUs = false;
  function skipYtmAd() {
    // Signal 1: .ytmusic-player-bar[has-advertisement] attribute
    const bar = document.querySelector('ytmusic-player-bar');
    const isAd = bar && (
      bar.hasAttribute('has-advertisement') ||
      !!bar.querySelector('.advertisement-string, [slot="skip-ad"], .ytmusic-ad-module') ||
      !!document.querySelector('ytmusic-player-queue-item[selected] [badge-style="BADGE_STYLE_TYPE_AD"]')
    );

    const video = document.querySelector('video');
    if (isAd && video) {
      if (!video.muted) { video.muted = true; ytmMutedByUs = true; }
      // Try dedicated skip; fall back to Next button.
      const skip = document.querySelector('[slot="skip-ad"], .ytmusic-ad-module button');
      if (skip) { skip.click(); return; }
      const next = document.querySelector('.next-button, ytmusic-player-bar #next-button, [data-testid="next"]');
      if (next) next.click();
    } else if (video && ytmMutedByUs) {
      video.muted = false;
      ytmMutedByUs = false;
    }
  }
  setInterval(skipYtmAd, 500);
  new MutationObserver(skipYtmAd).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['has-advertisement'] });
}
