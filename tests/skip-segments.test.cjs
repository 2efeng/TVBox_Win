'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { profile, validate } = require('../main/profile');

test('作品键严格区分订阅、站点和作品，分享链接只保留摘要', async () => {
  const { skipResourceKey } = await import('../renderer/js/player/skip-segments.js');
  const work = { sourceId: 'source', siteKey: 'demo', vodId: 0 };
  const url = '/api/ext/spider/demo/play?src=https%3A%2F%2Fexample.test%2Fa';
  const id = await skipResourceKey(work, url);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(await skipResourceKey({ ...work, vodId: '0', epIndex: 2 }, url + '&refresh=1'), id);
  assert.notEqual(await skipResourceKey(work, url + 'b'), id);
  for (const different of [{ sourceId: '' }, { sourceId: 'other' }, { siteKey: 'other' }, { vodId: 1 }]) {
    assert.notEqual(await skipResourceKey({ ...work, ...different }, url), id);
  }
  assert.equal(await skipResourceKey({ ...work, vodId: '' }, url), null);
  const shareKey = file => skipResourceKey({ siteKey: 'push', vodId: 'https://example.test/' + file }, '/api/spider/push/play');
  assert.match(await shareKey('a'), /^[0-9a-f]{64}$/);
  assert.notEqual(await shareKey('a'), await shareKey('b'));
});

test('只接受有效秒数，短花絮、未知片长及直播不触发跳过', async () => {
  const { skipTimes, fitsVideo } = await import('../renderer/js/player/skip-segments.js');
  const times = skipTimes({ skipIntro: 80, skipOutro: 100 });
  assert(fitsVideo(times, 1800));
  for (const duration of [NaN, Infinity, 0, 160, 180]) assert(!fitsVideo(times, duration));
  for (const n of [-1, 1.5, '90', 601, null]) {
    assert.deepEqual(skipTimes({ skipIntro: n, skipOutro: 600 }), { skipIntro: 0, skipOutro: 600 });
    assert.throws(() => validate('tvboxw_skips', { ['a'.repeat(64)]: { skipIntro: n, skipOutro: 30 } }));
  }
  const { resumeInfo } = await import('../renderer/js/player-context.js');
  assert.equal(resumeInfo({ duration: 1800, currentTime: 1800 }).startSeek, 0);
  assert.equal(resumeInfo({ duration: 1800, currentTime: 920 }).startSeek, 920);
});

test('按作品保存和清除，重启、跨窗口写入冲突及迁移均保留正确配置', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-skips-'));
  const Channel = global.BroadcastChannel;
  let db = profile(dir), conflict = true;
  const A = 'a'.repeat(64), B = 'b'.repeat(64);
  const first = { skipIntro: 80, skipOutro: 100 }, second = { skipIntro: 40, skipOutro: 0 };
  const key = 'tvboxw_skips';
  global.BroadcastChannel = EventTarget;
  global.window = { addEventListener() {}, tvboxNative: { profile(req) {
    if (conflict && req.key === key && req.op === 'put') {
      conflict = false;
      db({ ...req, value: { [B]: second } });
    }
    return structuredClone(db(req));
  } } };
  t.after(() => {
    global.BroadcastChannel = Channel;
    delete global.window;
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && /^tvbox-skips-[\w-]{6}$/.test(path.basename(dir))) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const store = await import('../renderer/js/store.js');
  assert(store.saveSettings({ skipIntro: 90, skipOutro: 90, autoNext: true }));
  assert(!Object.hasOwn(store.getSettings(), 'skipIntro') && !Object.hasOwn(store.getSettings(), 'skipOutro'));
  assert(store.saveSkipTimes(A, first));
  db = profile(dir);
  assert.deepEqual(store.getSkipTimes(A), first);
  assert.deepEqual(store.getSkipTimes(B), second);
  const backup = store.exportProfile();
  assert(store.saveSkipTimes(A, { skipIntro: 0, skipOutro: 0 }));
  assert.equal(store.getSkipTimes(A), undefined);
  assert.deepEqual(store.getSkipTimes(B), second);
  db.prepareImport(backup).commit();
  assert.deepEqual(profile(dir)({ op: 'get', key }).value, { [A]: first, [B]: second });
});
