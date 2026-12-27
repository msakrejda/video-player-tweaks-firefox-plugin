# Video Player Tweaks

A Firefox extension giving Netflix, Disney+, Apple TV, Prime Video and Max the same controls.

| Key | Action |
| --- | --- |
| Space, media play/pause | Play / pause |
| ← / → | Back / forward 10s; hold to go faster |
| f | Toggle fullscreen |
| Esc | Leave fullscreen |
| c | Toggle English subtitles |
| r | "What was that?": back 10s, with English subtitles on for replayed section |
| Alt+Shift+H | Status panel: what the extension can see on this page |

Keys are left alone while you type and on pages that aren't playing a title.

## Install

- To try it: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and
  pick `manifest.json`. It lasts until Firefox restarts. `npm start` does the same in a fresh profile.
- To keep it: release Firefox only installs signed extensions. Run `npm run build` and submit the
  zip to addons.mozilla.org as an unlisted (self-distributed) add-on to get a signed copy.

## How it works

- `src/page.js` runs in the page's world: it notices subtitle listings as the player downloads
  them, and calls Netflix's player object (setting `currentTime` there crashes the player).
- `src/adapters.js` has one adapter per site. Site-specific fixes go here.
- `src/parsers.js` reads HLS, DASH, Prime and Netflix listings, and WebVTT and TTML subtitles.
- `src/subtitles.js` loads the English track and draws it. If no subtitle files were captured, it
  switches on the site's own English track where it can.
- `src/main.js` handles keys and media keys.

When something breaks, start with Alt+Shift+H. "Video: NOT FOUND" points to the adapter's
`isPlayerPage()`; zero listings means the site changed how it delivers subtitles.

If you use `c`, leave the site's own subtitles off: turning ours off reveals the site's again.

## Tests

`npm test` runs real Firefox against fake players on the sites' hostnames. It needs Firefox,
ffmpeg and openssl. It can't tell you whether the real sites have changed.
`MPRIS=1 dbus-run-session -- node test/run.js desktop` also tests media keys via the desktop.
