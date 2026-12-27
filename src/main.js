// Keyboard and media-key handling.
(() => {
  const SEEK_SECONDS = 10;
  const HELD_SEEK_INTERVAL_MS = 200;

  let holdStarted = 0;
  let lastSeekAt = 0;
  let seekTarget = null;
  let lastSeekResult = 'not tried';
  let lastMediaKeyAt = 0;
  const swallowed = new Set(); // keys whose keyup must also be hidden from the site

  // --- Actions -------------------------------------------------------------

  function seekBy(video, delta) {
    if (adapter.isAd()) {
      overlay.toast("Can't seek during an ad");
      return false;
    }
    const now = performance.now();
    // Players seek asynchronously, so successive steps build on the last target.
    const from = seekTarget !== null && now - lastSeekAt < 1000 ? seekTarget : video.currentTime;
    const { seekable, duration } = video;
    const end = Number.isFinite(duration)
      ? duration
      : seekable.length ? seekable.end(seekable.length - 1) : Infinity;
    // Stop just short of the end so that holding the key doesn't skip to the next episode.
    const limit = Math.max(from, end - 1);
    seekTarget = Math.max(0, Math.min(limit, from + delta));
    lastSeekAt = now;
    adapter.seekTo(video, seekTarget).then(
      () => (lastSeekResult = 'ok'),
      (error) => {
        lastSeekResult = String(error);
        seekTarget = null;
        overlay.toast('Seek failed');
      }
    );
    return true;
  }

  // 10s per step at first, growing the longer the key is held.
  function seekKey(video, direction, repeat) {
    const now = performance.now();
    if (!repeat) holdStarted = now;
    else if (now - lastSeekAt < HELD_SEEK_INTERVAL_MS) return;
    const held = now - holdStarted;
    const step = !repeat || held < 1500 ? 1 : held < 3000 ? 2 : held < 5000 ? 3 : 6;
    if (seekBy(video, direction * SEEK_SECONDS * step)) {
      overlay.toast(`${direction < 0 ? '⏪' : '⏩'} ${SEEK_SECONDS * step}s`, 700);
    }
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    // The player already fills the page, so making the page fullscreen works on every site.
    else document.documentElement.requestFullscreen().catch(() => overlay.toast('Fullscreen was blocked'));
  }

  function rewindWithSubtitles(video) {
    const resumeAt = video.currentTime;
    if (seekBy(video, -SEEK_SECONDS)) {
      subtitles.showUntil(resumeAt);
      overlay.toast('⏪ What did they say?');
    }
  }

  function showStatus(video) {
    const s = subtitles.status();
    overlay.toast(
      [
        `Site: ${adapter.name}`,
        `Video: ${video ? 'found' : 'NOT FOUND'}`,
        `Last seek: ${lastSeekResult}`,
        `Ad playing: ${adapter.isAd() ? 'yes' : 'no'}`,
        `Subtitle listings captured: ${s.listings} (${s.english} with English)`,
        `Subtitles: ${s.source}, ${s.cues} lines`,
      ].join('\n'),
      8000
    );
  }

  // --- Keyboard ------------------------------------------------------------

  const keyActions = {
    ' ': (video, e) => e.repeat || adapter.togglePlay(video),
    f: (video, e) => e.repeat || toggleFullscreen(),
    c: (video, e) => e.repeat || subtitles.toggle(),
    r: (video, e) => e.repeat || rewindWithSubtitles(video),
    ArrowLeft: (video, e) => seekKey(video, -1, e.repeat),
    ArrowRight: (video, e) => seekKey(video, 1, e.repeat),
  };

  const mediaKeyActions = {
    MediaPlayPause: (video) => adapter.togglePlay(video),
    MediaPlay: (video) => video.paused && adapter.togglePlay(video),
    MediaPause: (video) => video.pause(),
    MediaStop: (video) => video.pause(),
    MediaRewind: (video) => seekBy(video, -SEEK_SECONDS),
    MediaFastForward: (video) => seekBy(video, SEEK_SECONDS),
  };

  function isTyping(event) {
    const el = event.composedPath()[0];
    if (!(el instanceof Element)) return false;
    if (el.isContentEditable || el.matches('textarea, select')) return true;
    return el.matches('input:not([type=range], [type=checkbox], [type=radio], [type=button], [type=submit])');
  }

  function claim(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
    swallowed.add(event.code || event.key);
  }

  // A media key can arrive both as a key event and through the media session; act on one.
  function claimMediaKey() {
    const now = performance.now();
    if (now - lastMediaKeyAt < 300) return false;
    lastMediaKeyAt = now;
    return true;
  }

  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted || event.isComposing) return;
    if (!event.repeat) swallowed.delete(event.code || event.key);

    if (event.altKey && event.shiftKey && event.code === 'KeyH') {
      claim(event);
      showStatus(adapter.findVideo());
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;

    if (event.key === 'Escape') {
      // Usually the browser handles this itself; this covers sites that lock the key.
      if (document.fullscreenElement) {
        claim(event);
        document.exitFullscreen();
      }
      return;
    }

    if (Object.hasOwn(mediaKeyActions, event.key)) {
      const video = adapter.findVideo();
      if (!video) return;
      claim(event);
      if (!event.repeat && claimMediaKey()) mediaKeyActions[event.key](video);
      return;
    }

    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (!Object.hasOwn(keyActions, key) || isTyping(event)) return;
    const video = adapter.findVideo();
    if (!video) return;
    claim(event);
    keyActions[key](video, event);
  }, true);

  // Sites (and focused buttons) also react to keypress and keyup.
  for (const type of ['keypress', 'keyup']) {
    window.addEventListener(type, (event) => {
      if (!swallowed.has(event.code || event.key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (type === 'keyup') swallowed.delete(event.code || event.key);
    }, true);
  }

  // --- Media keys via the OS -------------------------------------------------

  // Browsers usually route hardware media keys here rather than sending key events. Sites set
  // their own handlers too, so put ours back whenever playback changes state.
  function installMediaSession() {
    if (!navigator.mediaSession || !adapter.findVideo()) return;
    const handlers = {
      play: (video) => video.paused && adapter.togglePlay(video),
      pause: (video) => video.pause(),
      seekbackward: (video) => seekBy(video, -SEEK_SECONDS),
      seekforward: (video) => seekBy(video, SEEK_SECONDS),
    };
    for (const [action, run] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, () => {
          const video = adapter.findVideo();
          if (video && claimMediaKey()) run(video);
        });
      } catch {
        // Action not supported by this browser.
      }
    }
  }

  const hooked = new WeakSet();
  function hookVideo() {
    const video = adapter.findVideo();
    if (!video || hooked.has(video)) return;
    hooked.add(video);
    for (const type of ['playing', 'pause']) video.addEventListener(type, installMediaSession);
    installMediaSession();
  }
  // Polling also finds videos in shadow roots, whose events don't reach the document.
  setInterval(() => document.hidden || hookVideo(), 2000);
})();
