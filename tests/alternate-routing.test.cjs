'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { dispatchExtSpider, _internal: { buildState, resolveSiteEngine } } = require('../lib/ext-source-engine');

const subscription = 'https://source.example/group/config.json';
const cms = 'https://movie.example/api.php/provide/vod/';
const cz = ['csp_NewCzGuard', 'csp_NewCz', 'csp_Czsapp'];
const unmapped = ['csp_Auete', 'csp_Dm84', 'csp_T4'];
const entry = (api, ext) => ({ key: api, type: 3, name: cz.includes(api) ? '📔厂长┃不卡' : api.slice(4), api, ext });

test('厂长没有可用规则时明确提示查找备用站，只有立播使用 libvio', () => {
  const state = buildState(subscription, { sites: [
    ...cz.map(api => entry(api)),
    { key: '立播', name: '🌟立播┃不卡', type: 3, api: 'csp_LibvioGuard' }
  ] }, []);
  for (const api of cz) {
    const site = state.byKey.get(api);
    assert.equal(site._engine, 'unsupported', api);
    assert.equal(site._ok, false, api);
    assert.equal(site._needsAlternate, true, api);
    assert.equal(site._alias, undefined, api);
    assert.equal(site._extCmsBase, undefined, api);
  }
  const libvio = state.byKey.get('立播');
  assert.equal(libvio._engine, 'backend');
  assert.equal(libvio._alias, 'libvio');
  assert.equal(libvio._ok, true);
  assert.equal(state.stats.playable, 1);
});

test('其他内容站不能仅按类别借用立播或片库接口', () => {
  for (const api of unmapped) {
    const result = resolveSiteEngine(entry(api), subscription);
    assert.ok(['unsupported', 'drpy'].includes(result.engine), api);
    assert.equal(result.alias, undefined, api);
  }
});

test('重建站点时丢弃旧别名、旧接口和旧备用标记，保留原始 key', () => {
  const stale = { ...entry('csp_NewCzGuard'), key: '厂长', _alias: 'libvio', _extCmsBase: cms };
  const direct = { ...entry('csp_Czsapp', { url: cms }), key: '厂长', _needsAlternate: true };
  const state = buildState(subscription, { sites: [stale, direct] }, []);
  const original = state.byKey.get('厂长');
  assert.equal(original._alias, undefined);
  assert.equal(original._extCmsBase, undefined);
  assert.equal(original._needsAlternate, true);
  const second = state.byKey.get('厂长_2');
  assert.equal(second._origKey, '厂长');
  assert.equal(second._engine, 'cms');
  assert.equal(second._extCmsBase, cms);
  assert.notEqual(second._needsAlternate, true);
});

test('有明确的本站 CMS 接口时优先使用该接口，普通网页不能当作 CMS', () => {
  for (const api of [...cz, ...unmapped]) {
    const result = resolveSiteEngine(entry(api, cms), subscription);
    assert.equal(result.engine, 'cms', api);
    assert.equal(result.ok, true, api);
    const site = buildState(subscription, { sites: [entry(api, cms)] }, []).byKey.get(api);
    assert.equal(site._engine, 'cms', api);
    assert.equal(site._extCmsBase, cms, api);
    assert.equal(site._alias, undefined, api);
    assert.equal(site._ok, true, api);
    assert.notEqual(site._needsAlternate, true, api);
  }
  const web = resolveSiteEngine(entry('csp_NewCzGuard', 'https://movie.example/'), subscription);
  assert.equal(web.engine, 'unsupported');
  assert.equal(web.alias, undefined);
});

test('厂长直连 CMS 的首页、分类与详情使用同一站点和影片 ID', async t => {
  const calls = [];
  const server = http.createServer((req, res) => {
    const { pathname, searchParams: q } = new URL(req.url, root);
    res.setHeader('Content-Type', 'application/json');
    if (pathname === '/config') {
      const site = { ...entry('csp_NewCzGuard', root + '/api.php/provide/vod/'), key: '厂长' };
      return res.end(JSON.stringify({ sites: [site] }));
    }
    calls.push([pathname, q.get('ac'), q.get('t'), q.get('ids')]);
    const item = { vod_id: 'cz-42', vod_name: '本站影片', vod_pic: root + '/movie.jpg' };
    if (q.get('ac') === 'detail') item.vod_play_url = '正片$' + root + '/sample.mp4';
    res.end(JSON.stringify({ class: [{ type_id: 'movie', type_name: '电影' }], list: [item] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const root = 'http://127.0.0.1:' + server.address().port;
  const call = (action, body = {}) => dispatchExtSpider(root + '/config', '厂长', action, body);
  const home = await call('home');
  assert.equal(home.list?.[0].vod_name, '本站影片', home.error);
  const page = await call('category', { tid: home.class[0].type_id, pg: 1 });
  assert.equal(page.list?.[0].vod_id, home.list[0].vod_id, page.error);
  const detail = await call('detail', { id: page.list[0].vod_id });
  assert.equal(detail.list?.[0].vod_play_url, '正片$' + root + '/sample.mp4', detail.error);
  assert.deepEqual(calls, [
    ['/api.php/provide/vod/', 'list', null, null],
    ['/api.php/provide/vod/', 'videolist', 'movie', null],
    ['/api.php/provide/vod/', 'detail', null, 'cz-42']
  ]);
});
