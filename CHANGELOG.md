# Changelog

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
