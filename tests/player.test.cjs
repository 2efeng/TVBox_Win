const test = require('node:test');
const assert = require('node:assert/strict');

test('播放上下文往返保留中文和长剧集列表，兼容旧窗口的双参数链接', async () => {
  const { encodePayload, readPayload } = await import('../renderer/js/player-context.js');
  const item = { mode: 'detail', vodId: 'abc?name=中文&v=1', vodName: '第 1 集 🎬', lines: ['剧集'.repeat(12000)] };
  const encoded = encodeURIComponent(encodePayload(item));
  assert.deepEqual(readPayload('#p=' + encoded), item);
  assert.deepEqual(readPayload('#k=old&p=' + encoded), item);
  assert.equal(readPayload('#p=%'), null);
});

test('轨道探测失败重试有上限，换集后不再应用旧结果', async t => {
  const { createTrackProbe } = await import('../renderer/js/player/track-probe.js');
  const pending = [];
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    assert.equal(ms, 60000);
    pending.push(fn);
  });
  const state = { gen: 1 };
  const applied = [], messages = [];
  let calls = 0, resolveLate;
  const probe = createTrackProbe({
    state,
    currentUrl: () => String(state.gen),
    request: async() => {
      calls++;
      if (calls === 1) throw Error('offline');
      if (calls <= 3) return { error: 'range failed' };
      if (calls === 4) return new Promise(resolve => { resolveLate = resolve; });
      return { container: 'mkv' };
    },
    apply: meta => applied.push(meta),
    notify: message => messages.push(message)
  });
  await probe.probe();
  while (pending.length && calls < 5) {
    pending.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls, 3);
  assert.equal(messages.length, 3);
  assert.match(messages[2], /暂停/);
  probe.reset();
  const late = probe.probe();
  state.gen++;
  resolveLate({ container: 'mp4' });
  await late;
  assert.equal(applied.length, 0);
  await probe.probe();
  await probe.probe();
  assert.equal(calls, 5);
  assert.deepEqual(applied, [{ container: 'mkv' }, { container: 'mkv' }]);
});

test('分块字幕跨 UTF-8 字符、损坏行、末尾无换行和服务错误', async() => {
  const { subtitleEvents, fmtVttTime, toVTT } = await import('../renderer/js/player/subtitle-formats.js');
  const chunked = text => new ReadableStream({ start(c) {
    for (const byte of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(byte));
    c.close();
  } });
  const collect = async text => {
    const events = [];
    for await (const event of subtitleEvents(chunked(text))) events.push(event);
    return events;
  };
  const block = { type: 'blocks', blocks: [{ ms: 500, text: '第一集' }] };
  const done = { type: 'done', name: '中文字幕' };
  assert.deepEqual(await collect([JSON.stringify(block), 'broken', '', JSON.stringify(done)].join('\r\n')), [block, done]);
  await assert.rejects(collect('{"type":"error","error":"解析失败"}'), /解析失败/);
  assert.equal(fmtVttTime(59.9999), '00:01:00.000');
  assert.match(toVTT('1\n00:00:01,000 --> 00:00:02,000\n测试'), /^WEBVTT[\s\S]+测试/);
});
