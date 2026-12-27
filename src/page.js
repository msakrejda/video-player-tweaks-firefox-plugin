// Runs in the page's own JavaScript world. Two jobs:
//  1. notice subtitle listings as the player downloads them
//  2. perform the few operations that need page objects (Netflix's player, page-origin fetch)
// Talks to the content script through CustomEvents carrying JSON strings.
(() => {
  'use strict';
  const { parse, stringify } = JSON;
  const originalFetch = window.fetch;
  const emit = (name, data) =>
    document.dispatchEvent(new CustomEvent(name, { detail: stringify(data) }));

  // --- Capture -----------------------------------------------------------

  const looksRelevant = (url, type) =>
    /\.m3u8|\.mpd|PlaybackResources/i.test(url) || /mpegurl|dash\+xml/i.test(type || '');

  function inspect(url, text) {
    if (!text) return;
    if (text.startsWith('#EXTM3U')) {
      if (text.includes('TYPE=SUBTITLES')) emit('vpt:manifest', { kind: 'hls', url, text });
    } else if (/<MPD[\s>]/.test(text.slice(0, 2000))) {
      emit('vpt:manifest', { kind: 'dash', url, text });
    } else if (text.includes('"subtitleUrls"')) {
      emit('vpt:manifest', { kind: 'prime', url, text });
    }
  }

  window.fetch = function fetch(...args) {
    const promise = originalFetch.apply(this, args);
    promise
      .then((res) => {
        if (looksRelevant(res.url, res.headers.get('content-type'))) {
          return res.clone().text().then((text) => inspect(res.url, text));
        }
      })
      .catch(() => {});
    return promise;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const watched = new WeakSet();
  XMLHttpRequest.prototype.open = function open(...args) {
    if (!watched.has(this)) {
      watched.add(this);
      this.addEventListener('load', () => {
        try {
          if (!looksRelevant(this.responseURL, this.getResponseHeader('content-type'))) return;
          const body = this.response;
          if (typeof body === 'string') inspect(this.responseURL, body);
          else if (body instanceof ArrayBuffer) inspect(this.responseURL, new TextDecoder().decode(body));
          else if (this.responseType === 'json') inspect(this.responseURL, stringify(body));
        } catch {
          // Never let our bookkeeping disturb the player.
        }
      });
    }
    return originalOpen.apply(this, args);
  };

  const isNetflix = /(^|\.)netflix\.com$/.test(location.hostname);

  if (isNetflix) {
    // Netflix manifests arrive encrypted, so catch them once decrypted and parsed.
    JSON.parse = function (...args) {
      const value = parse.apply(this, args);
      try {
        const movie = value?.result?.timedtexttracks ? value.result : value;
        if (Array.isArray(movie?.timedtexttracks) && movie.movieId) {
          emit('vpt:manifest', {
            kind: 'netflix',
            movieId: String(movie.movieId),
            tracks: movie.timedtexttracks,
          });
        }
      } catch {}
      return value;
    };
  }

  // --- Operations --------------------------------------------------------

  function netflixPlayer() {
    const api = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
    const ids = api.getAllPlayerSessionIds();
    // Browse-page previews have their own sessions; the real player's id starts with "watch".
    const id = ids.find((s) => String(s).startsWith('watch')) ?? ids[0];
    return api.getVideoPlayerBySessionId(id);
  }

  let previousTrack = null;
  const operations = {
    async fetch(url) {
      const res = await originalFetch.call(window, url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    },
    netflixSeekBy(ms) {
      const player = netflixPlayer();
      player.seek(Math.max(0, Math.round(player.getCurrentTime() + ms)));
      return true;
    },
    netflixSubtitles(on) {
      const player = netflixPlayer();
      if (!on) {
        if (previousTrack) player.setTimedTextTrack(previousTrack);
        previousTrack = null;
        return true;
      }
      const track = player
        .getTimedTextTrackList()
        .find((t) => /^en\b/i.test(t.bcp47 || '') && !t.isForcedNarrative && !t.isNoneTrack);
      if (!track) return false;
      previousTrack ??= player.getTimedTextTrack();
      player.setTimedTextTrack(track);
      return true;
    },
  };

  document.addEventListener('vpt:request', async (event) => {
    const { id, op, arg } = parse(event.detail);
    try {
      emit('vpt:response', { id, value: await operations[op](arg) });
    } catch (error) {
      emit('vpt:response', { id, error: String(error) });
    }
  });
})();
