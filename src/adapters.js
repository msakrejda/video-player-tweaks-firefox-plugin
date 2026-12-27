// One adapter per site, all sharing BaseAdapter's interface. Everything site-specific lives here
// (plus the native-subtitle selectors in overlay.css and Netflix's player calls in page.js).
class BaseAdapter {
  name = 'Generic';
  adSelector = null;

  // Whether this page is the player, as opposed to a browse page with preview clips.
  isPlayerPage() {
    return true;
  }

  findVideo() {
    if (!this.isPlayerPage()) return null;
    let best = null;
    let bestArea = 0;
    for (const video of allVideos()) {
      const { width, height } = video.getBoundingClientRect();
      const loaded = video.readyState > 0 || video.currentSrc || video.srcObject;
      // The real player fills most of the window; previews and thumbnails don't.
      if (!loaded || width < innerWidth * 0.6 || height < innerHeight * 0.4) continue;
      if (width * height > bestArea) {
        best = video;
        bestArea = width * height;
      }
    }
    return best;
  }

  togglePlay(video) {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }

  async seekTo(video, time) {
    video.currentTime = time;
  }

  // Position in the title itself, which is what subtitle times refer to.
  contentTime(video) {
    return video.currentTime;
  }

  // Id of the current title if captured manifests can be matched by id.
  titleId() {
    return null;
  }

  isAd() {
    if (!this.adSelector) return false;
    return [...document.querySelectorAll(this.adSelector)].some((el) => el.getClientRects().length);
  }

  // Fallback for when no subtitle files were captured: use the player's own English track.
  async setNativeSubtitles(video, on) {
    const track = [...video.textTracks].find(
      (t) => /^en/i.test(t.language) && t.kind !== 'metadata' && t.kind !== 'forced'
    );
    if (!track) return false;
    track.mode = on ? 'showing' : 'disabled';
    return true;
  }
}

class NetflixAdapter extends BaseAdapter {
  name = 'Netflix';
  adSelector = '[data-uia^="ads-info"]';

  isPlayerPage() {
    return location.pathname.startsWith('/watch');
  }

  // Setting currentTime directly crashes Netflix's player (error M7375).
  async seekTo(video, time) {
    await bridge.call('netflixSeekBy', (time - video.currentTime) * 1000);
  }

  titleId() {
    return /\/watch\/(\d+)/.exec(location.pathname)?.[1] ?? null;
  }

  setNativeSubtitles(video, on) {
    return bridge.call('netflixSubtitles', on);
  }
}

class DisneyAdapter extends BaseAdapter {
  name = 'Disney+';

  isPlayerPage() {
    return /\/(play|video)\//.test(location.pathname);
  }
}

class AppleAdapter extends BaseAdapter {
  name = 'Apple TV';
}

class MaxAdapter extends BaseAdapter {
  name = 'Max';

  isPlayerPage() {
    return /\/(watch|play)\b/.test(location.pathname);
  }
}

class PrimeAdapter extends BaseAdapter {
  name = 'Prime Video';
  adSelector = '.atvwebplayersdk-ad-timer, .atvwebplayersdk-ad-timer-text';
  #offset = null;

  // amazon.com also has ordinary product videos.
  isPlayerPage() {
    return Boolean(document.querySelector('.webPlayerSDKContainer, .dv-player-fullscreen, #dv-web-player'));
  }

  // currentTime includes ads and pre-rolls, so it can run ahead of the time shown on screen.
  // The displayed time is whole seconds, so currentTime - displayed lies in [offset, offset + 1);
  // the smallest value seen converges on the real offset.
  contentTime(video) {
    const shown = document.querySelector('.atvwebplayersdk-timeindicator-text')?.textContent;
    const match = /\d+(?::\d+)+/.exec(shown || '');
    if (match && !video.seeking) {
      const displayed = match[0].split(':').reduce((total, n) => total * 60 + Number(n), 0);
      const sample = video.currentTime - displayed;
      const moved = this.#offset === null || Math.abs(sample - this.#offset) > 1.5;
      this.#offset = moved ? sample : Math.min(this.#offset, sample);
    }
    return video.currentTime - (this.#offset ?? 0);
  }
}

// All videos in the document, including those inside shadow roots (Apple TV uses these).
function allVideos() {
  const videos = [...document.querySelectorAll('video')];
  if (videos.length) return videos;
  const openRoot = (el) =>
    el.openOrClosedShadowRoot ??
    (globalThis.chrome?.dom?.openOrClosedShadowRoot && el instanceof HTMLElement
      ? chrome.dom.openOrClosedShadowRoot(el)
      : el.shadowRoot);
  const visit = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.localName === 'video') videos.push(el);
      const shadow = openRoot(el);
      if (shadow) visit(shadow);
    }
  };
  visit(document);
  return videos;
}

const adapter = (() => {
  const host = location.hostname;
  if (/(^|\.)netflix\.com$/.test(host)) return new NetflixAdapter();
  if (/(^|\.)disneyplus\.com$/.test(host)) return new DisneyAdapter();
  if (/(^|\.)tv\.apple\.com$/.test(host)) return new AppleAdapter();
  if (/(^|\.)(primevideo|amazon)\.com$/.test(host)) return new PrimeAdapter();
  if (/(^|\.)(hbo)?max\.com$/.test(host)) return new MaxAdapter();
  return new BaseAdapter();
})();
