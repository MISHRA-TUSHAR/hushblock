# Contributing to Hushblock

Thanks for helping. Bug reports, filter fixes and code are all welcome.

## Reporting a problem

- **Ads showing, or a site broken?** Open an issue with the page URL, your Chrome version,
  what you expected, and what happened. Say whether it still happens with Hushblock turned
  off for that site (popup > site switch).
- **YouTube or Spotify ads back?** Rebuild first (`npm run build`), because the lists may
  already have a fix.

## Development

```sh
npm run build:offline   # rebuild from cached lists (fast)
npm test                # must pass before a PR
```

Then reload the extension in `chrome://extensions`.

- **No runtime dependencies.** The build, tests and extension use only Node.js and Chrome APIs.
- **Scriptlets** live in `src/scriptlets/library.mjs`. Each one is a self-contained
  `name(h, ...args)` method. It is serialized into the page, so it may only use `h` (helpers)
  and globals. Add short-name aliases to `ALIASES` and a test to `test/scriptlets.test.mjs`.
- **Page-world code** (scriptlets, `yt-main.js`, `spotify-main.js`) must stay stealthy:
  - Patch functions with `Proxy` so `toString()` stays native.
  - Never subclass or replace built-in constructors.
  - Never leave globals behind.
  - Never let an exception escape into the page.
- **Own filters** go in `src/rules/extra.txt`, in uBO syntax.

## Code of conduct

Be kind and constructive. Harassment of any kind isn't tolerated.

## License

By contributing, you agree that your contributions are licensed under GPL-3.0-or-later.
