const { test } = require('node:test');
const assert = require('node:assert/strict');

async function fixture(t, fetch) {
  const { createExternalAudio } = await import('../renderer/js/player/external-audio.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  t.mock.method(globalThis, 'fetch', fetch);
  const logs = [];
  const video = Object.assign(new EventTarget(), {
    currentTime: 8, duration: 150, readyState: 4, paused: false, volume: 1, seeking: false
  });
  const audio = createExternalAudio({
    video, S: { curHeader: {} }, currentRawUrl: () => 'http://127.0.0.1/sample.mkv',
    log: entry => logs.push(entry), notify: () => {}
  });
  // 不创建系统音频设备，只模拟时钟、事件和 PCM 输入。
  audio.ctx = { state: 'running', currentTime: 1, suspend() {}, resume() {} };
  audio.gain = { gain: { value: 1 } };
  audio.on = true;
  t.after(() => audio.stop());
  return { audio, video, logs, fire: name => video.dispatchEvent(new Event(name)) };
}

const settle = () => new Promise(resolve => { setImmediate(resolve); });

test('本地解码遇到连续网络异常和提前 EOF，共用三次重试上限', async t => {
  let requests = 0;
  const { audio, logs } = await fixture(t, async () => {
    if (++requests % 2) throw Error('reset');
    return new Response(new Uint8Array());
  });
  await audio.stream(8, audio.gen);
  for (const ms of [1500, 3000, 4500, 30000]) {
    t.mock.timers.tick(ms);
    await settle();
  }
  assert.equal(requests, 4);
  assert.equal(audio.on, false);
  assert.deepEqual(logs.map(e => e.event), ['audio_retry', 'audio_retry', 'audio_retry', 'audio_stop']);
});

test('暂停和拖动取消旧的音频重试，恢复后只从新位置请求一次', async t => {
  const calls = [];
  const { audio, video, fire } = await fixture(t, async (url, { signal }) => {
    calls.push({ url, signal });
    throw Error('offline');
  });
  await audio.stream(8, audio.gen);
  video.paused = true;
  fire('pause');
  t.mock.timers.tick(20000);
  assert.equal(calls.length, 1);
  assert(calls[0].signal.aborted);
  video.paused = false;
  fire('play');
  await settle();
  video.seeking = true;
  fire('seeking');
  t.mock.timers.tick(20000);
  assert.equal(calls.length, 2);
  assert(calls[1].signal.aborted);
  video.currentTime = 90;
  video.seeking = false;
  fire('seeked');
  await settle();
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /ss=89\.700$/);
  audio.stop();
  t.mock.timers.tick(20000);
  assert.equal(calls.length, 3);
});

test('解码请求没有收到响应头也会超时，暂停时不会再重启', async t => {
  const calls = [];
  const { audio, video, fire } = await fixture(t, (_url, { signal }) => {
    calls.push(signal);
    return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(Error('aborted'))); });
  });
  audio.resync();
  t.mock.timers.tick(31000);
  audio.checkSync();
  await settle();
  assert.equal(calls.length, 2);
  assert(calls[0].aborted);
  video.paused = true;
  fire('pause');
  t.mock.timers.tick(31000);
  audio.checkSync();
  assert.equal(calls.length, 2);
  assert(calls[1].aborted);
});

test('暂停时丢弃仍在等待视频时钟的音频批次，静音同步到本地解码', async t => {
  const { audio, video, fire } = await fixture(t, async () => new Response(new Uint8Array(192000)));
  let scheduled = 0;
  audio.feed = () => scheduled++;
  const task = audio.stream(8, audio.gen);
  await settle();
  video.muted = true;
  fire('volumechange');
  assert.equal(audio.gain.gain.value, 0);
  video.paused = true;
  fire('pause');
  t.mock.timers.tick(200);
  await task;
  assert.equal(scheduled, 0);
  assert.equal(audio.retryTimer, 0);
});
