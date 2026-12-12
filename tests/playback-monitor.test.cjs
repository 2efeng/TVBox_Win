const { test } = require('node:test');
const assert = require('node:assert/strict');

const api = () => import('../renderer/js/player/playback-monitor.js');
async function player() {
  const { createPlaybackMonitor } = await api();
  let now = 10;
  const video = Object.assign(new EventTarget(), { currentTime: 0, paused: false, seeking: false, ended: false });
  const state = { canplayed: true };
  const logs = [], timeouts = [];
  const monitor = createPlaybackMonitor(video, state, { clock: () => now, log: e => logs.push(e), timeout: k => timeouts.push(k) });
  monitor.begin();
  const tick = ms => { now += ms; monitor.check(); };
  const fire = name => video.dispatchEvent(new Event(name));
  return { monitor, logs, timeouts, state, video, tick, fire };
}

test('跨线路等待 90 秒后刚起播 385ms 不会误报超时，暂停超过阈值也不会误报', async () => {
  const { monitor, video, fire, tick, timeouts } = await player();
  monitor.ready();
  tick(5000);
  monitor.summary('change_line');
  monitor.begin();
  tick(90000);
  monitor.ready();
  tick(385);
  video.paused = true; fire('pause'); tick(90000);
  video.paused = false; fire('play'); tick(44999);
  assert.deepEqual(timeouts, []);
  fire('timeupdate'); tick(1);
  assert.deepEqual(timeouts, ['stall']);
  tick(90000);
  assert.equal(timeouts.length, 1);
});

test('拖动耗时与卡顿分开统计，每次关闭只记录一次，真正卡死的拖动可以恢复', async () => {
  const { monitor, video, fire, tick, logs, timeouts, state } = await player();
  monitor.ready();
  video.currentTime = 10; fire('timeupdate');
  fire('waiting'); tick(1200); fire('waiting'); fire('playing');
  assert.equal(state.stalls, 1);
  video.seeking = true; fire('seeking'); fire('waiting'); tick(2300);
  video.seeking = false; fire('seeked');
  monitor.summary('close'); monitor.summary('close');
  assert.equal(logs.filter(l => l.event === 'play_end').length, 1);
  const summary = logs.at(-1);
  assert.equal(summary.stallMs, 1200);
  assert.equal(summary.slowestSeekMs, 2300);
  assert.equal(summary.seeks, 1);
  monitor.begin(); monitor.ready(); video.seeking = true; fire('seeking'); tick(45001);
  assert.deepEqual(timeouts, ['seek']);
});

test('播放信息使用真实点击时间，只把当前连续范围当成可用缓存', async () => {
  const { launchOffset, bufferedEnd, isPanProxy } = await api();
  assert.equal(launchOffset(1500, 2000), -500);
  assert.equal(launchOffset(100, 90100), 0);
  const video = { currentTime: 12, buffered: { length: 2, start: i => [0, 599][i], end: i => [20, 600][i] } };
  assert.equal(bufferedEnd(video), 20);
  video.currentTime = 200;
  assert.equal(bufferedEnd(video), 200);
  assert(isPanProxy('http://127.0.0.1:9989/spider/muou/proxy/baidu/a?pst=mock'));
  assert(!isPanProxy('https://example.test/spider/other/proxy/data'));
});

test('长按方向键合并定位，切集取消未提交的旧定位', async () => {
  const { createKeySeek } = await api();
  let time = 10, changes = 0;
  const video = { duration: 90, readyState: 4, get currentTime() { return time; }, set currentTime(t) { time = t; changes++; } };
  const seek = createKeySeek(video, () => {});
  for (let i = 0; i < 10; i++)seek.step(5);
  assert.equal(changes, 0);
  seek.commit();
  assert.equal(time, 60);
  assert.equal(changes, 1);
  seek.step(-5); seek.cancel(); seek.commit();
  assert.equal(time, 60);
  seek.step(100); seek.commit(); assert.equal(time, 90);
});
