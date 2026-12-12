const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const sources = require('../lib/ext-source-engine');
const { drpyEngineCall, killStateWorkers } = require('../lib/sources/drpy');

test('外部源配置、CMS、内置 JS 源库及直播列表', async t => {
  const backend = http.createServer((req, res) => {
    const api = 'http://127.0.0.1:' + backend.address().port;
    if (req.url === '/config') {
      return res.end(JSON.stringify({ sites: [{ key: 'a', name: '站点', type: 1, api: api + '/vod' }] }));
    }
    res.end(JSON.stringify({ class: [{ type_id: '1', type_name: '电影' }], list: [{ vod_id: '1', vod_name: 'Demo' }] }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => { backend.closeAllConnections(); backend.close(); });
  const url = 'http://127.0.0.1:' + backend.address().port + '/config';
  const home = await sources.dispatchExtSpider(url, 'a', 'home', {});
  assert.equal(home.list?.[0]?.vod_name, 'Demo', home.error);
  const local = await sources._internal.getSource('drpy-corpus://');
  assert(local.sites.length > 0);
  assert.equal(local.sites[0]._engine, 'drpy');
  const channels = sources.parseM3UChannels('#EXTM3U\n#EXTINF:-1 group-title="频道",演示\nhttps://example.test/live');
  assert.equal(channels[0].name, '演示');
  assert.deepEqual(sources.parseTxtChannels('频道,#genre#\n演示,https://example.test/live'), channels);
  const state = sources._internal.buildState(url, { sites: [], lives: [{}] }, []);
  await Promise.all([sources._internal.getLives(state), sources._internal.getLives(state)]);
  assert.equal(state.byKey.has('__lives__'), false);
  assert.equal(state.stats.total, 0);
});

test('Worker 初始化失败后释放并发槽，后续任务仍可执行', async t => {
  const state = { drpyWorkers: new Map(), baseUrl: 'http://example.test/' };
  t.after(() => killStateWorkers(state));
  const site = { key: 'test', _drpy: { kind: 'inline', code: '' } };
  for (let i = 0; i < 7; i++) {
    await assert.rejects(drpyEngineCall(state, site, 'search', { wd: 'A' }), /蜘蛛源为空/);
  }
  site._drpy.code = 'function search(wd){return JSON.stringify({list:[{vod_name:wd}]});}';
  const results = await Promise.all(['甲', '乙'].map(wd => drpyEngineCall(state, site, 'search', { wd })));
  assert.deepEqual(results.map(r => r.list[0].vod_name), ['甲', '乙']);
  assert.equal(state.drpyWorkers.size, 1);
});
