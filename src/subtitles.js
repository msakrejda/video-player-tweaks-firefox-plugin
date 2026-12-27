// Collects subtitle listings from captured manifests, loads English cues on demand, draws them.
const subtitles = (() => {
  const titles = []; // newest first: { id, tracks, cues?: Promise }
  let enabled = false;
  let rewindUntil = null; // currentTime at which a "what did they say?" rewind has caught up
  let cues = null;
  let cuesKey = null; // which video the current cues (or the loading attempt) belong to
  let usingNative = false;
  let timer = null;

  bridge.onManifest((manifest) => {
    let tracks = [];
    try {
      if (manifest.kind === 'hls') tracks = parsers.parseHlsMaster(manifest.text, manifest.url);
      if (manifest.kind === 'dash') tracks = parsers.parseDash(manifest.text, manifest.url);
      if (manifest.kind === 'prime') tracks = parsers.parsePrime(manifest.text);
      if (manifest.kind === 'netflix') tracks = parsers.parseNetflix(manifest.tracks);
    } catch (error) {
      console.warn('[video-player-tweaks] could not read manifest', error);
    }
    if (!tracks.length) return;
    titles.unshift({ id: manifest.movieId ?? null, tracks });
    titles.length = Math.min(titles.length, 12);
    if (wanted() && !cues) cuesKey = null; // retry with the new listing
  });

  const wanted = () => enabled || rewindUntil !== null;

  function englishTrack(tracks) {
    const english = tracks.filter((t) => /^en(g)?\b/i.test(t.lang) && !t.forced);
    return english.find((t) => !t.sdh) ?? english[0];
  }

  async function mapLimited(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
          const i = next++;
          results[i] = await fn(items[i]);
        }
      })
    );
    return results;
  }

  async function loadTrack(track) {
    const files = track.playlist
      ? parsers
          .parseHlsSegments(await bridge.call('fetch', track.playlist), track.playlist)
          .map((url) => ({ url, offset: 0 }))
      : track.files;
    const parts = await mapLimited(files, 6, async ({ url, offset }) => {
      try {
        return { offset, ...parsers.parseSubtitleFile(await bridge.call('fetch', url)) };
      } catch {
        return null; // one missing segment shouldn't lose the rest
      }
    });
    // HLS segments may each count from their own origin; line them up with the first one.
    const origin = parts.find((p) => p?.timestampMap != null)?.timestampMap ?? 0;
    const seen = new Set();
    const all = [];
    for (const part of parts) {
      if (!part) continue;
      const shift = part.offset + (part.timestampMap != null ? part.timestampMap - origin : 0);
      for (const cue of part.cues) {
        const start = cue.start + shift;
        const key = `${start.toFixed(2)}|${cue.text}`;
        if (seen.has(key)) continue; // cues spanning a segment boundary appear in both
        seen.add(key);
        all.push({ start, end: cue.end + shift, text: cue.text });
      }
    }
    return all.sort((a, b) => a.start - b.start);
  }

  function loadTitle(title) {
    const track = englishTrack(title.tracks);
    if (!track) return Promise.resolve([]);
    title.cues ??= loadTrack(track).catch((error) => {
      console.warn('[video-player-tweaks] could not load subtitles', error);
      title.cues = null;
      return [];
    });
    return title.cues;
  }

  // Players preload the next episode and trailers, so check that the cues span this video.
  function fits(list, video) {
    if (!list.length) return false;
    if (!Number.isFinite(video.duration)) return true;
    const last = list[list.length - 1].end;
    return last <= video.duration + 30 && last >= video.duration * 0.5;
  }

  async function findCues(video) {
    const id = adapter.titleId();
    if (id) {
      const title = titles.find((t) => t.id === id);
      return title ? loadTitle(title) : [];
    }
    for (const title of titles.slice(0, 5)) {
      const list = await loadTitle(title);
      if (fits(list, video)) return list;
    }
    return [];
  }

  const keyFor = (video) => `${location.pathname}|${video.currentSrc}`;

  async function refresh(video) {
    const key = keyFor(video);
    cuesKey = key;
    cues = null;
    const found = await findCues(video);
    if (cuesKey !== key || !wanted()) {
      if (cuesKey === key) cuesKey = null;
      return;
    }
    if (found.length) {
      cues = found;
      if (usingNative) {
        usingNative = false;
        adapter.setNativeSubtitles(video, false).catch(() => {});
      }
      return;
    }
    if (!usingNative) {
      usingNative = await adapter.setNativeSubtitles(video, true).catch(() => false);
      if (!usingNative) overlay.toast('No English subtitles found', 2500);
      else if (!wanted()) stop(video);
    }
  }

  function tick() {
    const video = adapter.findVideo();
    if (!video) {
      overlay.setActive(false);
      rewindUntil = null;
      if (!wanted()) stop(null);
      return;
    }
    if (cuesKey !== keyFor(video)) {
      if (cuesKey !== null) rewindUntil = null; // moved on to another title
      if (wanted()) refresh(video);
    }
    if (rewindUntil !== null && !video.seeking && video.currentTime >= rewindUntil) {
      rewindUntil = null;
    }
    if (!wanted()) return stop(video);
    overlay.setActive(Boolean(cues));
    if (!cues) return;
    const now = adapter.contentTime(video);
    const showing = cues.filter((c) => c.start <= now && now < c.end).map((c) => c.text);
    overlay.setSubtitle([...new Set(showing)].join('\n'));
  }

  function start() {
    timer ??= setInterval(tick, 100);
    tick();
  }

  function stop(video) {
    clearInterval(timer);
    timer = null;
    overlay.setActive(false);
    if (usingNative && video) adapter.setNativeSubtitles(video, false).catch(() => {});
    usingNative = false;
    if (!cues) cuesKey = null; // so the next request tries again
  }

  return {
    toggle() {
      enabled = !enabled;
      overlay.toast(enabled ? 'English subtitles on' : 'English subtitles off');
      start();
    },
    showUntil(time) {
      rewindUntil = Math.max(time, rewindUntil ?? 0);
      start();
    },
    status() {
      const english = titles.filter((t) => englishTrack(t.tracks)).length;
      return {
        listings: titles.length,
        english,
        cues: cues?.length ?? 0,
        source: cues ? 'captured' : usingNative ? "site's own" : 'none loaded',
      };
    },
  };
})();
