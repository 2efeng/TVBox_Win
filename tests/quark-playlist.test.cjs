'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

// 用侧栏实际点击回调检查目录切换与剧集原下标，无需登录或访问网盘。
class Element extends EventTarget {
  nodeType = 1;
  children = [];
  dataset = {};
  style = {};
  classList = { add() {}, remove() {} };
  set innerHTML(value) {
    if (value) assert.match(value, /^<svg [^>]+>.*<\/svg>$/);
    this.replaceChildren();
  }
  append(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  remove() {}
  querySelector(selector) {
    if (selector === '[data-current]') return this.children.find(c => c.dataset.current);
    return null;
  }
  setAttribute(key, value) { this[key] = value; }
  click() { this.dispatchEvent(new Event('click')); }
  scrollIntoView() { this.located = true; }
}

async function sidePanel(t, eps, epIndex = 0, providerId = 'quark') {
  const body = new Element(), locate = new Element();
  const chips = () => body.children.at(-1).children;
  const channel = global.BroadcastChannel;
  global.BroadcastChannel = class {};
  global.window = new EventTarget();
  global.document = {
    createElement: tag => Object.assign(new Element(), { tag }), createTextNode: text => text,
    querySelector: selector => {
      if (selector === '#btnLocate') return locate;
      if (selector === '#sideBody') return body;
      if (selector === '#sideBody .ep-chip[data-current]') return chips().find(c => c.dataset.current);
      return new Element();
    }
  };
  t.after(() => { delete global.window; delete global.document; global.BroadcastChannel = channel; });
  const { initPlaylist } = await import('../renderer/js/player/playlist.js');
  const line = { name: '原画', eps: eps.map((name, fileId) => ({
    name, id: Buffer.from(JSON.stringify({ providerId, shareId: 'test', fileId })).toString('base64')
  })) };
  const S = { lines: [{ name: '极速' }, line], lineIndex: 1, epIndex };
  const snapshot = structuredClone(S);
  const clicks = [];
  initPlaylist({ S, work: {}, currentLine: () => line, currentEp: () => line.eps[S.epIndex],
    selectEp: (...args) => clicks.push(args) })();
  t.after(() => assert.deepEqual(S, snapshot));
  return { tools: body.children.find(c => c.className === 'ep-tools'), picker: body.children.find(c => c.id === 'epDirectory'), chips, clicks, locate };
}

const optionLabels = picker => picker.children.filter(c => c.tag === 'option')
  .map(option => option.children.map(span => span.children[0]).join(' · '));

test('搜索、倒序、原名和定位只更改显示，不改变播放下标', async t => {
  const names = [289,290,291,292].map(n => '[1.6GB]Series.S01E' + n + '.2160p.HEVC.mkv');
  const { tools, chips, clicks, locate } = await sidePanel(t, names, 1);
  const [find, order, raw] = tools.children;
  const input = find.children[1];
  order.click();
  assert.equal(chips()[0].title, names[3]);
  input.value = '第291集';
  input.dispatchEvent(new Event('input'));
  assert.equal(chips().length, 1);
  assert.equal(chips()[0].title, names[2]);
  raw.click();
  assert.equal(chips()[0].children[0], names[2]);
  assert.deepEqual(clicks, []);
  chips()[0].click();
  assert.deepEqual(clicks, [[1,2,0]]);
  locate.click();
  assert.equal(chips().length, 4);
  assert.ok(chips()[2].located && chips()[2].dataset.current);
});

test('夸克按完整目录区分同季版本，切目录不播放，点击与定位沿用原始下标', async t => {
  const root = '【剧集】示例合集（S1-S10）';
  const hd = root + '/示例合集（高清）1-10季 1080P版/示例合集：第四季';
  const uhd = root + '/示例合集 (2026) 1-10季 4K版/示例合集 第四季 (120集)';
  const names = [`[3.9MB]004.mp4【${hd}】`, `[13.1MB]4.mp4【${uhd}】`, `[4.1MB]005.mp4【${hd}】`];
  const { picker, chips, clicks, locate } = await sidePanel(t, names, 1);
  assert.deepEqual(optionLabels(picker), ['1080P · 第四季 · 2 集', '4K · 第四季 · 1 集']);
  assert.equal(picker.selectedIndex, 1);
  assert.equal(picker.title, uhd);
  assert.equal(chips().length, 1);
  assert.equal(chips()[0].title, names[1]);
  picker.selectedIndex = 0;
  picker.dispatchEvent(new Event('change'));
  assert.equal(picker.title, hd);
  assert.deepEqual(chips().map(c => c.children[0]), ['004.mp4', '005.mp4']);
  assert.deepEqual(clicks, []);
  chips()[1].click();
  assert.deepEqual(clicks, [[1, 2, 0]]);
  locate.click();
  assert.equal(picker.selectedIndex, 1);
  assert(chips()[0].located && chips()[0].dataset.current);
});

test('长目录优先显示分季，保留父目录和完整路径，相同集数只显示一次', async t => {
  const folder = '双版本合集【1-5季】/04.海岸线第四季（2集）';
  const names = ['第1集.mp4【' + folder + '】', '第2集.mp4【' + folder + '】', '其它.mp4【第5季】'];
  const {picker, chips, clicks} = await sidePanel(t, names);
  const [current] = picker.children.filter(c => c.tag === 'option');
  assert.equal(picker.title, folder);
  assert.equal(current.title, folder);
  assert.deepEqual(current.children[0].children.map(part=>part.children[0]), ['04.海岸线第四季','双版本合集【1-5季】']);
  assert.equal(current.children[1].children[0], '2 集');
  chips()[1].click();
  assert.deepEqual(clicks, [[1,1,0]]);
});

test('相同清晰度和季号保留区分版本的子目录，根目录文件也可选', async t => {
  const { picker, chips } = await sidePanel(t, ['预告.mp4', '1.mp4【4K/国语/第一季】', '1.mp4【4K/粤语/第一季】']);
  assert.deepEqual(optionLabels(picker), ['根目录 · 1 集', '4K / 国语 / 第一季 · 1 集', '4K / 粤语 / 第一季 · 1 集']);
  assert.equal(chips()[0].title, '预告.mp4');
});

test('百度两条原画线路按真实目录和集号连播，旧进度、换线和定位指向同一文件', async t => {
  const { parseLines } = await import('../renderer/js/spider.js');
  const { resolveEpisode, matchEpisode } = await import('../renderer/js/player/playback-state.js');
  const counts = [10, 10, 10, 10, 10, 10, 7, 6];
  const names = counts.flatMap((count, i) => {
    const season = 'S0' + (i + 1);
    return Array.from({ length: count }, (_, j) =>
      '[3.1GB]' + (j ? 'A' : 'Z') + '.' + season + 'E' + (j + 1) + '.1080p.mkv【示例/' + season + '】');
  });
  const line = mode => names.map((name, fileId) => name + '$' + Buffer.from(JSON.stringify({
    providerId: 'baidu', shareId: 'test', fileId, mode
  })).toString('base64'));
  const original = line('original');
  const lines = parseLines({
    vod_play_from: '百度原画$$$百度原画(无限)',
    vod_play_url: [...original.slice(10), ...original.slice(0, 10)].join('#') + '$$$' + line('unlimited').reverse().join('#')
  });
  for (const l of lines) assert.deepEqual(l.eps.map(ep => ep.name), names);
  const old = { lineName: '百度原画', epIndex: 0, epId: original[10].split('$')[1], currentTime: 17 };
  assert.deepEqual(resolveEpisode(lines, old), { li: 0, ei: 10, seek: 17 });
  assert.equal(matchEpisode(lines[0], 10, lines[1]), 10);

  const { picker, chips, clicks, locate } = await sidePanel(t, lines[1].eps.map(ep => ep.name), 10, 'baidu');
  assert.deepEqual(optionLabels(picker), counts.map((count, i) => 'S0' + (i + 1) + ' · ' + count + ' 集'));
  assert.equal(picker.selectedIndex, 1);
  picker.selectedIndex = 7;
  picker.dispatchEvent(new Event('change'));
  assert.equal(chips().length, 6);
  assert.deepEqual(clicks, []);
  chips()[5].click();
  assert.deepEqual(clicks, [[1, 72, 0]]);
  locate.click();
  assert.equal(picker.selectedIndex, 1);
  assert.ok(chips()[0].located && chips()[0].dataset.current);
});

test('百度按文件夹区分同名文件和根目录，单目录与其他网盘保留返回顺序', async () => {
  const { parseLines } = await import('../renderer/js/spider.js');
  const parse = (providerId, names) => {
    const id = Buffer.from(JSON.stringify({ providerId, shareId: 'test' })).toString('base64');
    return parseLines({ vod_play_url: names.map(n => n + '$' + id).join('#') })[0].eps.map(ep => ep.name);
  };
  const files = ['01.mp4【【合集】/S10】', '01.mp4【【合集】/S2】', '预告.mp4'];
  assert.deepEqual(parse('baidu', files), files.slice().reverse());
  assert.deepEqual(parse('quark', files), files);
  const single = ['S02E01.mp4【合集】', 'S01E01.mp4【合集】'];
  assert.deepEqual(parse('baidu', single), single);
});

for (const provider of ['quark', 'baidu', 'uc']) {
  test(provider + ' 单目录或未启用目录时仍显示全部原始集名', async t => {
    const names = ['[2MB]1.mp4【第一季】', provider === 'uc' ? '[3MB]2.mp4【第二季】' : '[3MB]2.mp4【第一季】'];
    const { picker, chips } = await sidePanel(t, names, 0, provider);
    assert.equal(picker, undefined);
    assert.deepEqual(chips().map(c => c.children[0]), names);
  });
}
