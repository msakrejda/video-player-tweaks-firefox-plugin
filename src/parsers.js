// Subtitle and manifest parsing. A cue is { start, end, text }, in seconds.
const parsers = (() => {
  const ENTITIES = { amp: '&', lt: '<', gt: '>', nbsp: ' ', lrm: '', rlm: '', quot: '"', apos: "'" };

  function clockToSeconds(text) {
    return text.split(':').reduce((total, part) => total * 60 + parseFloat(part), 0);
  }

  function cleanVttText(text) {
    return text
      .replace(/<[^>]*>/g, '')
      .replace(/&(\w+);/g, (match, name) => ENTITIES[name] ?? match)
      .trim();
  }

  // `timestampMap` is the HLS X-TIMESTAMP-MAP header, in seconds.
  function parseVtt(source) {
    const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const cues = [];
    let timestampMap = null;
    const header = /^X-TIMESTAMP-MAP=(.*)$/m.exec(text);
    if (header) {
      const mpegts = /MPEGTS:(\d+)/.exec(header[1]);
      const local = /LOCAL:([\d:.]+)/.exec(header[1]);
      if (mpegts && local) {
        timestampMap = Number(mpegts[1]) / 90000 - clockToSeconds(local[1]);
      }
    }
    for (const block of text.split(/\n{2,}/)) {
      const lines = block.split('\n');
      const at = lines.findIndex((line) => line.includes('-->'));
      if (at < 0) continue;
      const timing = /([\d:.]+)\s*-->\s*([\d:.]+)/.exec(lines[at]);
      const body = cleanVttText(lines.slice(at + 1).join('\n'));
      if (timing && body) {
        cues.push({ start: clockToSeconds(timing[1]), end: clockToSeconds(timing[2]), text: body });
      }
    }
    return { cues, timestampMap };
  }

  function parseTtml(source) {
    const doc = new DOMParser().parseFromString(source, 'text/xml');
    const root = doc.documentElement;
    const param = (name) => {
      const attr = [...root.attributes].find((a) => a.localName === name);
      return attr ? attr.value : null;
    };
    const [num, den] = (param('frameRateMultiplier') || '1 1').split(/[\s:]+/).map(Number);
    const frameRate = (Number(param('frameRate')) || 30) * (num / (den || 1));
    const tickRate = Number(param('tickRate')) || 1;

    const toSeconds = (value) => {
      if (!value) return NaN;
      const offset = /^([\d.]+)(h|ms|m|s|f|t)$/.exec(value);
      if (offset) {
        const n = parseFloat(offset[1]);
        const scale = { h: 3600, m: 60, s: 1, ms: 0.001, f: 1 / frameRate, t: 1 / tickRate };
        return n * scale[offset[2]];
      }
      const parts = value.split(':');
      const frames = parts.length === 4 ? Number(parts.pop()) / frameRate : 0;
      return clockToSeconds(parts.join(':')) + frames;
    };

    const textOf = (node) => {
      if (node.nodeType === Node.TEXT_NODE) return node.nodeValue.replace(/\s+/g, ' ');
      if (node.localName === 'br') return '\n';
      return [...node.childNodes].map(textOf).join('');
    };

    const cues = [];
    for (const p of doc.getElementsByTagNameNS('*', 'p')) {
      const start = toSeconds(p.getAttribute('begin'));
      const end = p.hasAttribute('end')
        ? toSeconds(p.getAttribute('end'))
        : start + toSeconds(p.getAttribute('dur'));
      const text = textOf(p).replace(/ *\n */g, '\n').trim();
      if (text && end > start) cues.push({ start, end, text });
    }
    return cues;
  }

  function parseSubtitleFile(source) {
    return /^\s*(\uFEFF)?WEBVTT/.test(source)
      ? parseVtt(source)
      : { cues: parseTtml(source), timestampMap: null };
  }

  function hlsAttributes(line) {
    const attributes = {};
    for (const [, key, quoted, bare] of line.matchAll(/([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)) {
      attributes[key] = quoted ?? bare;
    }
    return attributes;
  }

  // Master playlist -> subtitle renditions.
  function parseHlsMaster(text, baseUrl) {
    const seen = new Set();
    const tracks = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('#EXT-X-MEDIA:')) continue;
      const a = hlsAttributes(line);
      if (a.TYPE !== 'SUBTITLES' || !a.URI) continue;
      const forced = a.FORCED === 'YES' || /forced/i.test(a.NAME || '');
      const sdh = /transcribes-spoken-dialog|describes-music/i.test(a.CHARACTERISTICS || '')
        || /\b(sdh|cc)\b/i.test(a.NAME || '');
      const key = [a.LANGUAGE, a.NAME, forced, sdh].join('|');
      if (seen.has(key)) continue; // the same rendition is repeated for each quality group
      seen.add(key);
      tracks.push({ lang: a.LANGUAGE || '', forced, sdh, playlist: new URL(a.URI, baseUrl).href });
    }
    return tracks;
  }

  function parseHlsSegments(text, baseUrl) {
    return text
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => new URL(line, baseUrl).href);
  }

  // DASH manifest -> text tracks. Handles plain files and segmented text; not text inside MP4.
  function parseDash(text, baseUrl) {
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    const children = (el, name) => [...el.children].filter((c) => c.localName === name);
    const child = (el, name) => children(el, name)[0];
    const resolve = (el, base) => {
      const node = child(el, 'BaseURL');
      return node ? new URL(node.textContent.trim(), base).href : base;
    };
    const duration = (value) => {
      const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(value || '');
      if (!m) return NaN;
      const [d, h, min, s] = m.slice(1).map((n) => Number(n || 0));
      return d * 86400 + h * 3600 + min * 60 + s;
    };

    const mpd = doc.documentElement;
    const mpdBase = resolve(mpd, baseUrl);
    const tracks = new Map();
    let clock = 0;
    const periods = children(mpd, 'Period');
    periods.forEach((period, index) => {
      const start = duration(period.getAttribute('start'));
      if (!Number.isNaN(start)) clock = start;
      const periodStart = clock;
      let length = duration(period.getAttribute('duration'));
      if (Number.isNaN(length)) {
        const next = periods[index + 1] && duration(periods[index + 1].getAttribute('start'));
        length = (next || duration(mpd.getAttribute('mediaPresentationDuration'))) - periodStart;
      }
      clock += length || 0;
      const periodBase = resolve(period, mpdBase);

      for (const set of children(period, 'AdaptationSet')) {
        const rep = child(set, 'Representation');
        if (!rep) continue;
        const mime = rep.getAttribute('mimeType') || set.getAttribute('mimeType') || '';
        if (!/text\/vtt|ttml\+xml/.test(mime)) continue;
        const roles = children(set, 'Role').map((r) => r.getAttribute('value')).join(' ');
        const base = resolve(rep, resolve(set, periodBase));
        const template = child(rep, 'SegmentTemplate') || child(set, 'SegmentTemplate');
        const files = template
          ? expandTemplate(template, rep, base, length)
          : [base];

        const lang = set.getAttribute('lang') || '';
        const forced = /forced/.test(roles);
        const sdh = /caption/.test(roles);
        const key = [lang, forced, sdh].join('|');
        if (!tracks.has(key)) tracks.set(key, { lang, forced, sdh, files: [] });
        const track = tracks.get(key);
        // Two sets for one language in one period are alternatives, not a continuation.
        if (track.files.some((f) => f.period === index)) continue;
        track.files.push(...files.map((url) => ({ url, offset: periodStart, period: index })));
      }
    });
    return [...tracks.values()];

    function expandTemplate(template, rep, base, length) {
      const media = template.getAttribute('media') || '';
      const timescale = Number(template.getAttribute('timescale')) || 1;
      let number = Number(template.getAttribute('startNumber') ?? 1);
      const url = (time) =>
        new URL(
          media.replace(/\$(\w*)(?:%0(\d+)d)?\$/g, (match, name, width) => {
            const value = {
              '': '$',
              RepresentationID: rep.getAttribute('id'),
              Bandwidth: rep.getAttribute('bandwidth'),
              Number: number,
              Time: time,
            }[name];
            return value === undefined ? match : String(value).padStart(Number(width || 0), '0');
          }),
          base
        ).href;

      const urls = [];
      const timeline = child(template, 'SegmentTimeline');
      if (timeline) {
        let time = 0;
        for (const s of children(timeline, 'S')) {
          if (s.hasAttribute('t')) time = Number(s.getAttribute('t'));
          const d = Number(s.getAttribute('d'));
          let repeat = Number(s.getAttribute('r') || 0);
          if (repeat < 0) repeat = Math.ceil((length * timescale - time) / d) - 1;
          for (let i = 0; i <= repeat && urls.length < 5000; i++) {
            urls.push(url(time));
            time += d;
            number++;
          }
        }
      } else {
        const d = Number(template.getAttribute('duration')) / timescale;
        const count = d && length ? Math.min(5000, Math.ceil(length / d)) : 1;
        for (let i = 0; i < count; i++, number++) urls.push(url(i * d * timescale));
      }
      return urls;
    }
  }

  // Prime Video's playback-resources JSON -> subtitle files.
  function parsePrime(text) {
    const tracks = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        if (key === 'subtitleUrls' && Array.isArray(value)) {
          for (const s of value) {
            if (!s?.url) continue;
            tracks.push({
              lang: s.languageCode || '',
              forced: /forced|narrative/i.test(`${s.type} ${s.subtype}`),
              sdh: /sdh|caption|\bcc\b/i.test(`${s.type} ${s.subtype} ${s.displayName}`),
              files: [{ url: s.url, offset: 0 }],
            });
          }
        } else {
          visit(value);
        }
      }
    };
    visit(JSON.parse(text));
    return tracks;
  }

  function parseNetflix(list) {
    const tracks = [];
    for (const t of list) {
      if (t.isNoneTrack || !t.ttDownloadables) continue;
      // Skip image-based formats; every other profile is TTML or WebVTT.
      const profile = Object.keys(t.ttDownloadables).find((p) => !/cmisc|image|png/i.test(p));
      const file = t.ttDownloadables[profile];
      const url = file?.urls?.[0]?.url ?? Object.values(file?.downloadUrls ?? {})[0];
      if (!url) continue;
      tracks.push({
        lang: t.language || '',
        forced: Boolean(t.isForcedNarrative),
        sdh: /closedcaptions/i.test(t.rawTrackType || ''),
        files: [{ url, offset: 0 }],
      });
    }
    return tracks;
  }

  return {
    parseSubtitleFile, parseVtt, parseHlsMaster, parseHlsSegments, parseDash, parsePrime, parseNetflix,
  };
})();
if (typeof module !== 'undefined') module.exports = parsers;
