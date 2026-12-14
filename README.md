<p align="center">
  <img src="src/icons/icon-128.png" width="96" height="96" alt="Hushblock logo">
</p>

<h1 align="center">Hushblock</h1>

<p align="center">
  An open-source Manifest V3 ad blocker for Chrome.<br>
  The filter lists uBlock Origin uses, compiled into Chrome's native blocking engine,<br>
  plus dedicated ad removal for YouTube and the Spotify web player.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-blue.svg"></a>
  <img alt="Manifest V3" src="https://img.shields.io/badge/manifest-v3-4f46e5.svg">
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-brightgreen.svg">
</p>

---

## Features

- **Network blocking** with ~20,000 declarativeNetRequest rules compiled from uBlock filters,
  EasyList, EasyPrivacy, Peter Lowe's list and uBlock's badware/privacy/unbreak lists.
  These cover roughly 116,000 filters, because plain hostname filters are merged into shared rules.
- **Popup and popunder ads**: about 5,800 `$popup` filters from the lists. Chrome's blocking
  rules can't express them, so Hushblock watches new tabs and closes the ones that match.
- **Regional lists**: 36 language and country lists (IndianList, EasyList Germany, RU AdList,
  AdGuard Japanese, …). Lists matching your browser languages or country are turned on
  automatically. You can switch any of them on or off in the popup.
- **Element hiding**: site-specific and generic cosmetic filters, plus procedural filters
  (`:has-text()`, `:upward()`, `:xpath()`, `:remove()` and more).
- **Scriptlets**: 40+ original implementations of the uBO scriptlets the lists use
  (`json-prune-fetch-response`, `set-constant`, `abort-on-property-read`, …), injected only
  on the sites that need them.
- **YouTube**: uBlock's YouTube filters by default. The optional "Extra YouTube blocking" switch
  also strips ad data from player responses, removes Shorts ads, skips ads stitched into the
  video stream (SSAP) and suppresses the anti-adblock popup. It is off by default because
  YouTube can detect it and refuse to play (error 282054944).
- **Spotify web player**: ads are removed from the play queue before they play. A silent clip
  stands in for any ad audio that still loads, and the tab is muted as a last resort.
- **Toolbar popup**: global switch, per-site switch, blocked-request and closed-popup counts,
  and per-list toggles.
- **Privacy**: no telemetry, no remote configuration, no accounts. The only network traffic
  is the filter-list download at build time, on your machine.
- **Zero dependencies**: the build and tests need only Node.js.

## Install

Hushblock isn't on the Chrome Web Store. You build it and load it unpacked.

**Requirements:** Chrome 122+ and Node.js 20+.

```sh
git clone https://github.com/MISHRA-TUSHAR/hushblock.git
cd hushblock
npm run build        # downloads the filter lists and writes dist/
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `dist/` folder.
3. Reload any tabs that were already open.

Keep the `dist/` folder in place. Chrome loads the extension from it.

## Updating the filter lists

Filter lists change daily, and YouTube rules especially. To update:

```sh
npm run build
```

Hushblock checks hourly for a newer build in `dist/` and reloads itself, so no clicks are needed.

On macOS you can schedule a weekly rebuild (Mondays 10:00):

```sh
./scripts/install-autoupdate.sh     # install the LaunchAgent
./scripts/uninstall-autoupdate.sh   # remove it
```

## How it works

```
filter lists ──► build/compile.mjs ──► dist/
                    │
                    ├─ network filters ─► rulesets/*.json      static DNR rulesets, one per list
                    ├─ regex filters ───► rulesets/regex.json   dynamic rules, checked with isRegexSupported
                    ├─ cosmetic filters ► cosmetic/*.json       injected by the service worker
                    └─ ##+js(...) ──────► scriptlets/<name>.js  MAIN world, document_start, per-site
```

| Layer | Filter syntax | Implementation |
|---|---|---|
| Network | `\|\|ads.example^$third-party` | Static `declarativeNetRequest` rules. `\|\|host^` filters are merged into `requestDomains` rules. |
| Priorities | `@@`, `$important`, `$badfilter` | removeparam/csp 1, block 10, redirect 11, allow 30, `$important` +30. `$badfilter` is applied at build time. |
| Redirects | `$redirect=noopjs` | Neutered resources in `src/resources/` (noop JS, GIF, silent media, GA/GTM shims). |
| Element hiding | `example.com##.ad` | `scripting.insertCSS` with user origin, so pages can't override it. |
| Generic hiding | `##.ad-banner` | Lazy: only selectors keyed on class/id names actually present on the page are injected. |
| Procedural | `:has-text()`, `:upward()` … | A small engine in `content/cosmetic.js`. |
| Scriptlets | `##+js(json-prune, …)` | `src/scriptlets/library.mjs`, bundled into one file per scriptlet and registered only on matching hosts. |
| YouTube | | `content/yt-main.js` and `content/yt-skip.js`. See below. |
| Spotify | | `content/spotify-main.js` and `content/spotify.js`. See below. |

### YouTube

`content/yt-main.js` runs in the page before YouTube's own scripts:

- **Ad data**: removes `adPlacements` / `adSlots` / `playerAds` from player responses
  (`fetch`, XHR and `ytInitialPlayerResponse`).
- **Shorts**: removes feed entries flagged `isAd`.
- **Stitched-in ads (SSAP)**: tracks server-side ad segments and seeks to the content.
- **Anti-adblock popup**: removes the enforcement message from responses and
  `ytInitialData`, and neutralises the detection callbacks and timer.
- **Stealth**: every hook is a `Proxy` of the native function (so `toString()` still reports
  native code), and there are no page-visible globals.

`content/yt-skip.js` is the DOM-level fallback. It mutes and skips any ad that still plays,
and removes the popup and resumes playback if one renders.

### Spotify (web player)

`content/spotify-main.js` rewrites the player's play queue (the track-playback `state_machine`)
in both `fetch` responses and dealer WebSocket messages:

- Transitions that lead into an ad are re-linked past it.
- Any ad left starts at its own end, so it finishes immediately.

Ad audio from `2mdn.net` / `amillionads.com` is redirected to a 1-second silent clip, and
`content/spotify.js` mutes the tab if an ad still shows. Spotify's own API requests are never
blocked, because that breaks the player.

## Project layout

```
build/
  compile.mjs          filter-list compiler
  lists.json           which lists to compile (toggle "enabled")
src/
  manifest.json        template; the build adds the rulesets
  background.js        service worker: rulesets, dynamic rules, script registration, CSS injection
  popup.html/.js       toolbar popup
  content/             cosmetic engine, YouTube and Spotify scripts
  scriptlets/          scriptlet library
  resources/           redirect targets
  rules/extra.txt      Hushblock's own filters (uBO syntax)
  icons/               generated by tools/make-icons.py
test/                  rule validator and behaviour tests (no browser needed)
scripts/               macOS auto-update LaunchAgent
```

## Customising

- **Add filters:** put them in `src/rules/extra.txt` (uBO syntax) and rebuild.
- **Add or remove lists:** edit `build/lists.json`. `trusted: true` lets a list use
  `trusted-*` scriptlets; only enable it for lists you trust.
- **Offline rebuild:** `npm run build:offline` reuses the copies cached in `build/.cache/`.

## Tests

```sh
npm test
```

- `validate-rules`: checks every generated DNR rule against Chrome's constraints.
- `scriptlets`: scriptlet behaviour, including YouTube ad pruning end to end.
- `spotify`: queue rewriting via `fetch` and WebSocket.
- `youtube`: response cleaning, Shorts, SSAP, anti-adblock and stealth.

## Limitations

- **Unpacked only:** Hushblock isn't packaged for the Chrome Web Store.
- **YouTube and Spotify change often.** Rebuild for fresh lists. If ads come back,
  please [open an issue](../../issues).
- **Spotify:** only the web player (`open.spotify.com`) is covered, not the desktop or mobile apps.
- **Popups:** a matching popup tab is closed right after it opens, so it may flash briefly.
- **Rule budget:** Chrome allows about 30,000 static rules by default. Turning on many regional
  lists at once can go over it. Lists that don't fit stay off, and a warning is logged.
- **Unsupported scriptlets:** a few are missing. `npm run build` lists the ones the lists use that
  the library lacks.

## Legal

Blocking ads may break the terms of service of some sites, including YouTube and Spotify.
You are responsible for how you use this software. If you can, support the creators and
services you use.

## Credits

- [uBlock Origin](https://github.com/gorhill/uBlock) and uBO Lite, for the architecture this
  project follows and the [uAssets](https://github.com/uBlockOrigin/uAssets) filter lists.
- [EasyList](https://easylist.to/) and [Peter Lowe's list](https://pgl.yoyo.org/adservers/).
- Hushblock's code is original. The filter lists are downloaded at build time and keep their
  own licenses. They are not included in this repository.

## License

[GPL-3.0-or-later](LICENSE)
