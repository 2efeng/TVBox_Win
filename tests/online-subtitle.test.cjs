const { test } = require('node:test');
const http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

// 使用本机模拟字幕源和翻译接口，不依赖第三方服务或真实影片。
test('字幕匹配、跨集缓存和取消翻译', async t => {
  let requests = 0, translations = 0, aborted = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests++;
    if (url.pathname === '/translate') {
      translations++;
      if (url.searchParams.get('tl') === 'en') return res.end(JSON.stringify([[['Test Show']]]));
      res.on('close', () => { if (!res.writableEnded) aborted++; });
      return;
    }
    if (url.pathname === '/index.php') {
      const q = url.searchParams.get('search');
      if (q === '无结果') return res.end('empty');
      return res.end(['S01E01', 'S01E02', '2x03', 'S01E04'].map(tag => '<a href="subs/Test.Show.' + tag + '.html">Sample</a>').join(''));
    }
    if (url.pathname.endsWith('.html')) {
      const lang = url.pathname.includes('S01E04') ? 'en' : 'zh-CN';
      return res.end('<a href="' + url.pathname.replace('.html', '-' + lang + '.srt') + '">下载</a>');
    }
    if (url.pathname.endsWith('.srt')) {
      const msg = url.pathname.includes('S01E02') ? '第二集' : '其他';
      return res.end('1\n00:00:01,5 --> 00:00:03,25\n' + msg + '\n');
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = 'http://127.0.0.1:' + server.address().port;
  process.env.SUBTITLECAT_BASE = site;
  process.env.GTX_BASE = site + '/translate';
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { resolveOnlineSubtitle, parseTitleAndEpisode, selectCandidate } = require('../lib/online-subtitle');
  const find = async ep => {
    let blocks = [];
    await resolveOnlineSubtitle({ title: '测试剧', ep }, b => blocks.push(...b));
    return blocks;
  };
  assert.equal((await find('第01集'))[0].text, '其他');
  const second = await find('第02集');
  assert.deepEqual(second, [{ ms: 1500, end: 3250, text: '第二集' }]);
  const fetched = requests;
  assert.deepEqual(await find('第02集'), second);
  assert.equal(requests, fetched);
  assert.equal(translations, 0);
  assert.equal((await find('Test.Show.S02E03.1080p.mkv')).length, 1);
  await assert.rejects(find('Test.Show.S03E02.mkv'), /匹配/);
  const episode = parseTitleAndEpisode('第02集', '测试剧').episode;
  assert.equal(selectCandidate([{ slug: 'show.s01e02' }, { slug: 'show.s02e02' }], episode), null);
  assert.equal(parseTitleAndEpisode('Test.Show.[S01E02].1080p.mkv', '').episode.e, 2);
  assert.equal(parseTitleAndEpisode('【第3集】演示', '').episode.e, 3);
  assert.equal(selectCandidate([{ slug: 'show.s01e01' }, { slug: 'movie.2024' }], null).slug, 'movie.2024');
  const ctl = new AbortController();
  const task = resolveOnlineSubtitle({ title: 'Test Show', ep: 'S01E04', signal: ctl.signal }, () => {});
  for (let i = 0; i < 100 && translations < 2; i++) await delay(10);
  assert.equal(translations, 2);
  ctl.abort();
  await assert.rejects(task, { name: 'AbortError' });
  for (let i = 0; i < 100 && !aborted; i++) await delay(10);
  assert.equal(aborted, 1);
});
