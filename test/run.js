// End-to-end tests: real Firefox, the real extension, and fake players served on the real
// hostnames (DNS is redirected to a local server). Needs firefox, ffmpeg and openssl.
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, 'tmp');
// SHARD=1/3 runs every third test, so that shards can run side by side.
const [shard, shards] = (process.env.SHARD || '1/1').split('/').map(Number);
const PORT = 8443 + shard - 1;
fs.mkdirSync(tmp, { recursive: true });
const file = (name) => path.join(tmp, name);
if (!fs.existsSync(file('v.webm'))) {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=10:d=600',
    '-f', 'lavfi', '-i', 'sine=d=600', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8',
    '-g', '20', '-b:v', '60k', '-c:a', 'libopus', '-b:a', '16k', file('v.webm')]);
}
if (!fs.existsSync(file('key.pem'))) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj',
    '/CN=localhost', '-keyout', file('key.pem'), '-out', file('cert.pem')], { stdio: 'ignore' });
}

// One cue per 5 seconds, saying which language and time it belongs to.
const clock = (s) => new Date(s * 1000).toISOString().slice(11, 23);
const range = (from, to) => Array.from({ length: (to - from) / 5 }, (_, i) => from + i * 5);
const vtt = (lang, from, to, header = '') => `WEBVTT\n${header}\n` +
  range(from, to).map((s) => `${clock(s)} --> ${clock(s + 5)}\n<i>${lang} ${s}</i>\n`).join('\n');
const ttml = (lang) => `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter"
  ttp:tickRate="1000"><body><div>${range(0, 600).map((s) =>
    `<p begin="${s * 1000}t" end="${(s + 5) * 1000}t">${lang}<br/>${s}</p>`).join('')}</div></body></tt>`;

const media = (lang, name, extra = '') =>
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="${name}",LANGUAGE="${lang}",${extra}URI="${lang}.m3u8"`;
const files = {
  '/master.m3u8': ['#EXTM3U', media('fr', 'Français'), media('en', 'English forced', 'FORCED=YES,').replace('en.m3u8', 'bad.m3u8'),
    media('en', 'English')].join('\n'),
  '/en.m3u8': '#EXTM3U\n#EXTINF:300,\nen-0.vtt\n#EXTINF:300,\nen-1.vtt\n#EXT-X-ENDLIST',
  '/en-0.vtt': vtt('EN', 0, 300, 'X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n'),
  // Second segment counts from zero again, offset by its timestamp map.
  '/en-1.vtt': vtt('EN+300', 0, 300, `X-TIMESTAMP-MAP=MPEGTS:${900000 + 300 * 90000},LOCAL:00:00:00.000\n`),
  '/en.ttml': ttml('EN'),
  '/fr.ttml': ttml('FR'),
  '/GetPlaybackResources': JSON.stringify({ timedTextUrls: { result: { subtitleUrls: [
    { url: `https://www.primevideo.com:${PORT}/fr.ttml`, languageCode: 'fr-fr', type: 'subtitle' },
    { url: `https://www.primevideo.com:${PORT}/en.ttml`, languageCode: 'en-us', type: 'subtitle' }] } } }),
  '/x.mpd': `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT10M"><Period>
    <AdaptationSet mimeType="text/vtt" lang="en"><Representation id="t1">
    <SegmentTemplate media="$RepresentationID$-$Number%03d$.dashvtt" duration="300" startNumber="1"/>
    </Representation></AdaptationSet></Period></MPD>`,
  '/t1-001.dashvtt': vtt('EN', 0, 300),
  '/t1-002.dashvtt': vtt('EN', 300, 600),
};

const video = '<video id=v src="/v.webm" preload=auto style="position:fixed;inset:0;width:100%;height:100%"></video>';
// The "site" has its own competing shortcuts, which must never fire.
const siteKeys = `window.siteKeys = [];
  for (const t of ['keydown', 'keyup', 'keypress']) for (const target of [window, document])
    target.addEventListener(t, (e) => siteKeys.push(t + ':' + e.key), true);`;
const page = (body, script) => `<!doctype html><meta charset=utf-8><script>${siteKeys}</script>
  <body style="height:3000px">${body}<input id=text><button id=b onclick="window.clicked=true">x</button><script>${script}</script>`;

const netflixScript = `
  const v = document.getElementById('v');
  window.apiSeeks = 0; window.nativeTrack = null;
  const player = {
    getCurrentTime: () => v.currentTime * 1000,
    seek: (ms) => { apiSeeks++; v.currentTime = ms / 1000; },
    getTimedTextTrackList: () => [{ bcp47: 'fr' }, { bcp47: 'en', isForcedNarrative: true }, { bcp47: 'en' }],
    getTimedTextTrack: () => ({ bcp47: null }),
    setTimedTextTrack: (t) => (nativeTrack = t.bcp47),
  };
  window.netflix = { appContext: { state: { playerApp: { getAPI: () => ({ videoPlayer: {
    getAllPlayerSessionIds: () => ['motion-billboard-1', 'watch-2'],
    getVideoPlayerBySessionId: (id) => (id === 'watch-2' ? player : null) } }) } } } };
  if (location.pathname === '/watch/42') JSON.parse(${JSON.stringify(JSON.stringify({ result: { movieId: 42, timedtexttracks: [
    { isNoneTrack: true, language: null },
    { language: 'en', rawTrackType: 'subtitles', ttDownloadables: { 'nflx-cmisc': { urls: [{ url: 'bad' }] }, 'imsc1.1': { urls: [{ url: `https://www.netflix.com:${PORT}/en.ttml` }] } } },
  ] } }))});`;

function html(host, url) {
  if (host.includes('netflix')) return page(video, netflixScript);
  if (host.includes('disney')) return page(video, `fetch('/master.m3u8')`);
  if (host.includes('max')) return page(video, `const x = new XMLHttpRequest(); x.open('GET', '/x.mpd'); x.responseType = 'arraybuffer'; x.send();`);
  if (host.includes('prime')) return page(`<div class=webPlayerSDKContainer>${video}<div class=atvwebplayersdk-timeindicator-text
      style="position:fixed;top:0"></div></div>`,
    // currentTime runs 20s ahead of the displayed time, as if an ad had been stitched in.
    `fetch('/GetPlaybackResources'); setInterval(() => {
      const t = Math.max(0, Math.floor(v.currentTime - 20));
      document.querySelector('.atvwebplayersdk-timeindicator-text').textContent =
        Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0') + ' / 9:40'; }, 50)`);
  return page('<div id=host></div>', // Apple TV: closed shadow root, native text track
    `const r = document.getElementById('host').attachShadow({ mode: 'closed' });
     r.innerHTML = ${JSON.stringify(video)}; window.v = r.querySelector('video');
     v.addTextTrack('subtitles', 'English', 'en').mode = 'disabled';`);
}

const server = https.createServer({ key: fs.readFileSync(file('key.pem')), cert: fs.readFileSync(file('cert.pem')) }, (req, res) => {
  const url = new URL(req.url, 'https://x');
  if (url.pathname === '/v.webm') {
    const size = fs.statSync(file('v.webm')).size;
    const [, from, to] = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '') || [0, 0, ''];
    const end = to ? Number(to) : size - 1;
    res.writeHead(req.headers.range ? 206 : 200, { 'content-type': 'video/webm', 'accept-ranges': 'bytes',
      'content-length': end - from + 1, ...(req.headers.range && { 'content-range': `bytes ${from}-${end}/${size}` }) });
    return fs.createReadStream(file('v.webm'), { start: Number(from), end }).pipe(res);
  }
  const body = files[url.pathname];
  if (!body && /\.\w+$/.test(url.pathname)) return res.writeHead(404).end();
  res.setHeader('content-type', body ? 'text/plain' : 'text/html');
  res.end(body ?? html(req.headers.host, url));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 6000) {
  let last;
  for (const start = Date.now(); Date.now() - start < ms; await sleep(50)) if ((last = await fn())) return last;
  assert.fail(`timed out: ${what}`);
}

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await puppeteer.launch({
    browser: 'firefox', executablePath: process.env.FIREFOX || '/usr/bin/firefox',
    headless: !process.env.HEADED, acceptInsecureCerts: true,
    extraPrefsFirefox: { 'network.dns.forceResolve': '127.0.0.1', 'full-screen-api.transition-duration.enter': '0 0',
      'full-screen-api.transition-duration.leave': '0 0', 'full-screen-api.warning.timeout': 0 },
  });
  await browser.installExtension(root);
  let failures = 0;
  const only = process.argv[2];
  let index = 0;

  async function test(name, url, fn) {
    if (index++ % shards !== shard - 1 || (only && !name.includes(only))) return;
    const p = await browser.newPage();
    try {
      await p.goto(url.replace(/^(https:\/\/[^/]+)/, `$1:${PORT}`), { waitUntil: 'load' });
      const h = {
        p,
        eval: (code) => p.evaluate(`(() => { const v = window.v || document.getElementById('v'); return (${code}); })()`),
        time: () => h.eval('v.currentTime'),
        seek: async (t) => { await h.eval(`(v.currentTime = ${t}, 1)`); await until(() => h.eval('!v.seeking'), 'seek'); },
        press: (k) => p.keyboard.press(k),
        near: async (t, tol = 1.5) => until(async () => Math.abs((await h.time()) - t) < tol, `time near ${t}, at ${await h.time()}`),
        subs: () => h.eval(`document.querySelector('.vpt-subtitles')?.textContent ?? ''`),
        toast: () => h.eval(`document.querySelector('.vpt-toast')?.textContent ?? ''`),
      };
      await until(() => h.eval('v.readyState >= 2'), 'video ready');
      await fn(h);
      console.log('ok   ', name);
    } catch (e) {
      failures++;
      console.log('FAIL ', name, '\n', e.message, '\n');
    }
    await p.close();
  }

  const disney = 'https://www.disneyplus.com/play/abc';
  await test('space toggles, site never sees it', disney, async (h) => {
    await h.p.focus('#b'); // a focused button must not be activated either
    await h.press('Space');
    await until(() => h.eval('!v.paused'), 'playing');
    await h.press('Space');
    await until(() => h.eval('v.paused'), 'paused');
    assert.deepEqual(await h.eval('siteKeys'), []);
    assert.equal(await h.eval('window.clicked ?? false'), false);
    assert.equal(await h.eval('scrollY'), 0);
  });
  await test('typing is left alone', disney, async (h) => {
    await h.p.focus('#text');
    await h.p.keyboard.type('f c r');
    assert.equal(await h.eval(`document.getElementById('text').value`), 'f c r');
    assert.equal(await h.eval('v.paused && !document.fullscreenElement'), true);
  });
  await test('arrows seek 10s', disney, async (h) => {
    await h.seek(100);
    await h.press('ArrowRight'); await h.near(110);
    await h.press('ArrowLeft'); await h.press('ArrowLeft'); await h.near(90);
    await h.seek(3); await sleep(1100);
    await h.press('ArrowLeft'); await h.near(0);
    await h.seek(595); await sleep(1100);
    await h.press('ArrowRight');
    await until(async () => (await h.time()) > 597, 'near end');
    assert.equal(await h.eval('v.ended'), false);
  });
  await test('holding an arrow accelerates', disney, async (h) => {
    await h.seek(10);
    const at = [];
    // Repeated keyDown without keyUp is delivered as auto-repeat.
    for (const start = Date.now(); Date.now() - start < 2600; await sleep(30)) {
      await h.p.keyboard.down('ArrowRight');
      at.push([Date.now() - start, await h.time()]);
    }
    await h.p.keyboard.up('ArrowRight');
    const when = (ms) => at.find(([t]) => t >= ms)[1];
    const early = when(1200) - when(200), late = at.at(-1)[1] - when(1600);
    console.log(`      first second: ${early}s, later second: ${late}s`);
    assert.ok(early >= 30 && early <= 60, `early ${early}`);
    assert.ok(late > early * 1.4, `late ${late}`);
  });
  await test('f and Esc control fullscreen', disney, async (h) => {
    const fs = () => h.eval('!!document.fullscreenElement');
    await h.press('f'); await until(fs, 'enter');
    await h.press('Space'); await until(() => h.eval('!v.paused'), 'space in fullscreen');
    await h.press('f'); await until(async () => !(await fs()), 'leave');
    await h.press('f'); await until(fs, 'enter again');
    await h.press('Escape'); await until(async () => !(await fs()), 'Esc leaves');
  });
  await test('browse pages are left alone', 'https://www.disneyplus.com/home', async (h) => {
    await h.press('Space');
    await until(() => h.eval('scrollY > 0'), 'page scrolls');
    assert.equal(await h.eval('v.paused'), true);
  });
  await test('Disney+ HLS subtitles', disney, async (h) => {
    await h.seek(102); await h.press('c');
    await until(async () => (await h.subs()) === 'EN 100', 'cue');
    await h.seek(402);
    await until(async () => (await h.subs()) === 'EN+300 100', 'cue in offset segment');
    await h.press('f'); await until(() => h.eval('!!document.fullscreenElement'), 'fullscreen');
    assert.equal(await h.eval(`document.querySelector('.vpt-layer').matches(':popover-open')`), true);
    if (process.env.SHOT) await h.p.screenshot({ path: process.env.SHOT });
    await h.press('f');
    await h.press('c');
    await until(async () => (await h.subs()) === '', 'off');
    assert.equal(await h.eval(`document.documentElement.classList.contains('vpt-active')`), false);
  });
  await test('rewind with subtitles until caught up', disney, async (h) => {
    await h.seek(122); await h.eval('(v.play(), 1)');
    await until(() => h.eval('!v.paused'), 'playing');
    await h.press('r');
    await until(async () => (await h.subs()).startsWith('EN 11'), 'subtitles appear');
    assert.ok((await h.time()) < 116);
    await until(async () => (await h.subs()) === '', 'subtitles go away', 15000);
    assert.ok((await h.time()) >= 121.9, `at ${await h.time()}`);
  });
  await test('Netflix seeks through its player and shows captured subtitles', 'https://www.netflix.com/watch/42', async (h) => {
    await h.seek(100);
    await h.press('ArrowRight'); await h.near(110);
    assert.equal(await h.eval('apiSeeks'), 1);
    await h.press('c');
    await until(async () => (await h.subs()) === 'EN\n110', 'cue');
  });
  await test('Netflix falls back to its own subtitles', 'https://www.netflix.com/watch/43', async (h) => {
    await h.press('c'); await until(async () => (await h.eval('nativeTrack')) === 'en', 'native on');
    await h.press('c'); await until(async () => (await h.eval('nativeTrack')) === null, 'native restored');
  });
  await test('Prime Video corrects for ad offset', 'https://www.primevideo.com/detail/x', async (h) => {
    await h.seek(102.5); await h.press('c');
    await until(async () => (await h.subs()) === 'EN\n80', 'cue at displayed time');
    await h.press('ArrowRight'); await h.near(112.5);
  });
  await test('Max DASH subtitles', 'https://play.max.com/video/watch/x', async (h) => {
    await h.seek(402); await h.press('c');
    await until(async () => (await h.subs()) === 'EN 400', 'cue');
  });
  await test('Apple TV shadow DOM and native track', 'https://tv.apple.com/us/episode/x', async (h) => {
    await h.press('Space'); await until(() => h.eval('!v.paused'), 'playing');
    await h.press('c'); await until(async () => (await h.eval('v.textTracks[0].mode')) === 'showing', 'native on');
    await h.press('c'); await until(async () => (await h.eval('v.textTracks[0].mode')) === 'disabled', 'native off');
  });
  // The route real media keys take on Linux. Run under dbus-run-session to keep it private.
  if (process.env.MPRIS) await test('media keys through the desktop', disney, async (h) => {
    const dbus = (...args) => execFileSync('gdbus', ['call', '--session', ...args], { encoding: 'utf8', stdio: 'pipe' });
    await h.press('Space'); await until(() => h.eval('!v.paused'), 'playing');
    const name = await until(() => /org\.mpris\.MediaPlayer2\.firefox[\w.]*/.exec(dbus('--dest', 'org.freedesktop.DBus',
      '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.ListNames'))?.[0], 'MPRIS service');
    const send = (method) => dbus('--dest', name, '--object-path', '/org/mpris/MediaPlayer2', '--method', `org.mpris.MediaPlayer2.Player.${method}`);
    await sleep(2500);
    // A site handler that does nothing must not win over ours.
    await h.eval(`(navigator.mediaSession.setActionHandler('pause', () => {}), navigator.mediaSession.setActionHandler('play', () => {}), 1)`);
    await h.press('Space'); await until(() => h.eval('v.paused'), 'paused by key'); await sleep(500);
    send('PlayPause'); await until(() => h.eval('!v.paused'), 'played by desktop'); await sleep(500);
    send('PlayPause'); await until(() => h.eval('v.paused'), 'paused by desktop');
  });
  await test('status panel', disney, async (h) => {
    await h.p.keyboard.down('Alt'); await h.p.keyboard.down('Shift');
    await h.press('KeyH');
    await h.p.keyboard.up('Shift'); await h.p.keyboard.up('Alt');
    assert.match(await h.toast(), /Site: Disney\+\nVideo: found/);
  });

  await browser.close();
  server.close();
  console.log(failures ? `${failures} failed` : 'all passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
