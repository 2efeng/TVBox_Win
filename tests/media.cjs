// 可选端到端媒体测试。没有系统 FFmpeg 时由应用的组件模块在独立临时目录准备。
// 只使用合成音视频、字幕及回环 HTTP 请求。
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), assert = require('assert/strict'), cp = require('child_process'), { once } = require('events');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-media-'));
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port };
const origin = http.createServer((req, res) => {
 const file = path.basename(req.url);
 if (!fs.existsSync(path.join(dir, file))) return res.writeHead(404).end();
 const buf = fs.readFileSync(path.join(dir, file));
 if (file.endsWith('.m3u8')) return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(buf);
 const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
 let s = +m?.[1] || 0, e = Math.min(Number(m?.[2] || buf.length - 1), buf.length - 1);
 if (s >= buf.length) return res.writeHead(416).end();
 res.writeHead(m ? 206 : 200, { 'content-type': file.endsWith('mp4') ? 'video/mp4' : 'video/x-matroska', 'content-length': e - s + 1, 'accept-ranges': 'bytes', ...(m ? { 'content-range': 'bytes ' + s + '-' + e + '/' + buf.length } : {}) });
 res.end(buf.subarray(s, e + 1));
});
(async() => {
const port = await listen(origin); process.env.TVBOX_WIN_PORT = String(port); process.env.TVBOX_PRELOAD_AUTOSTART = '0';
const component = require('../main/ffmpeg')(() => dir);
let ff = await component.ensure();
console.log('component', component.status);
if (!ff) throw Error('FFmpeg not ready');
function make(...params) { cp.execFileSync(ff, ['-v', 'error', '-nostdin', ...params], { cwd: dir, windowsHide: true, timeout: 35000 }); }
fs.writeFileSync(path.join(dir, 's.srt'), '1\n00:00:00,500 --> 00:00:01,800\nEpisode 1\n\n2\n00:00:02,000 --> 00:00:03,800\nSecond line\n');
make('-f', 'lavfi', '-i', 'testsrc2=size=360x240:rate=24:duration=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-i', 's.srt', '-map', '0', '-map', '1', '-map', '1', '-map', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a:0', 'ac3', '-c:a:1', 'aac', '-c:s', 'srt', 'sample.mkv');
make('-i', 'sample.mkv', '-map', '0:v', '-map', '0:a:1', '-map', '0:s:0', '-c', 'copy', '-c:s', 'mov_text', '-movflags', '+faststart', 'sample.mp4');
make('-i', 'sample.mp4', '-sn', '-c', 'copy', '-f', 'hls', '-hls_time', '2', 'sample.m3u8');
const gw = require('../main/server');
const bound = await gw.startServer({ dataRoot: dir });
const base = 'http://127.0.0.1:' + bound + '/api/';
const url = ext => encodeURIComponent('http://127.0.0.1:' + port + '/sample.' + ext);
const fetch0 = async(route) => fetch(base + route, { signal: AbortSignal.timeout(10000) });
try {
 for (const ext of ['mkv', 'mp4']) {
  const tracks = await (await fetch0('media_tracks?url=' + url(ext))).json();
  console.log(ext, tracks.audioTracks?.map(t => t.codec), tracks.subtitleTracks?.map(t => t.codec), tracks.error);
  assert.equal(tracks.audioTracks.length, ext === 'mkv' ? 2 : 1);
  assert.equal(tracks.subtitleTracks.length, 1);
  for (let i = 0; i < 2; i++) {
    const reply = await fetch0('subtitle/embed?url=' + url(ext) + '&track=' + tracks.subtitleTracks[0].trackId);
    const events = (await reply.text()).trim().split('\n').map(line => JSON.parse(line));
    const done = events.at(-1);
    console.log(ext, i === 0 ? 'fresh' : 'cached', done.type, done.cues, done.error || '');
    assert.equal(done.type, 'done');
    assert(done.text.includes('Episode 1') && done.text.includes('Second line'));
    if (!i) assert.equal(events.filter(e => e.type === 'blocks').flatMap(e => e.blocks).length, 2);
  }
  if (ext === 'mkv') {
    const tap = require('../lib/mkv-tap').createSubtitleTap('mock', tracks.subtitleTracks.map(t => ({ id: t.trackId, codec: t.codec })));
    const data = fs.readFileSync(path.join(dir, 'sample.mkv'));
    for (let i = 0; i < data.length; i += 512)tap.feed(i, data.subarray(i, i + 512));
    console.log('tap blocks', tap.events.length);
    assert.equal(tap.events.length, 2);
  }
 }
 const hls = await(await fetch0('stream?url=' + url('m3u8'))).text();
 console.log('HLS rewritten', hls.includes('/api/stream?')); assert(hls.includes('/api/stream?'));
 for (const ss of [0, 2]) {
  const r = await fetch0('audio_pcm?ss=' + ss + '&url=' + url('mkv'));
  const audio = Buffer.from(await r.arrayBuffer());
  console.log('PCM', ss, r.status, r.headers.get('content-type'), audio.length, 'bytes'); assert(audio.length >= (4.8 - ss) * 192000); assert(audio.some(b => b !== 0));
 }
} finally { gw.stopServer(); }
})().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => {
 origin.closeAllConnections(); origin.close();
 if (path.dirname(dir) === path.resolve(os.tmpdir()) && /^tvbox-media-[a-zA-Z0-9]{6}$/.test(path.basename(dir)))fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
