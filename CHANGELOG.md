# Changelog

## 1.1.0

- Popup and popunder blocking: `$popup` filters are compiled and new tabs that match are
  closed. The toolbar popup shows how many were closed on the current tab.
- 36 regional filter lists, turned on by browser language or country. Each regional list
  has its own network, regex, cosmetic and popup rules, so lists you turn off cost nothing.
- Per-list settings now use `lists` storage (the old `disabledLists` is migrated).
- If too many lists are on for Chrome's static rule budget, they are enabled one by one
  and the ones that fit are kept.
- New `webNavigation` permission (needed to see popup tabs).

## 1.0.0

First public release.

- Filter-list compiler: uBlock filters, EasyList, EasyPrivacy, Peter Lowe's list and uBlock
  badware/privacy/unbreak, compiled to static DNR rulesets and dynamic regex rules.
- Cosmetic filtering: site-specific, lazy generic, and procedural.
- 40+ scriptlets, injected per site in the MAIN world.
- YouTube:
  - strips ad data from player responses
  - removes Shorts ads
  - skips ads stitched into the stream (SSAP)
  - suppresses the anti-adblock popup
  - DOM fallback
- Spotify web player: removes ads from the play queue, with a silent-audio fallback and muting.
- Popup with global, per-site and per-list switches.
- Self-reload on a new build, and an optional macOS weekly auto-update.
