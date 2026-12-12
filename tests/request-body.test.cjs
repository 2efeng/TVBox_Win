const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { once } = require('node:events');

process.env.TVBOX_PRELOAD_AUTOSTART = '0';
const { setupOutbound } = require('../lib/proxy-preload');

test('媒体探测启用网络适配后，详情和播放 POST 的正文、编码及回调保持不变', async t => {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(Buffer.concat(chunks).toString());
    if (req.url === '/retry' && received.filter(s => s === '片头和片尾').length === 1) {
      req.socket.destroy();
      return;
    }
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: false });
  // 覆盖普通地址的重试分支，所有请求都仅连接到测试进程的随机回环端口。
  agent.createConnection = () => net.connect(port, '127.0.0.1');
  t.mock.method(os, 'networkInterfaces', () => ({
    Ethernet: [{ address: '192.0.2.1', family: 'IPv4', internal: false }]
  }));
  t.after(() => {
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  let endCallbacks = 0, writeCallbacks = 0;
  function send(host, route, data, prefix = '') {
    const url = 'http://' + host + ':' + port + route;
    const headers = { 'content-length': Buffer.byteLength(prefix) + Buffer.byteLength(data) };
    return new Promise((resolve, reject) => {
      const req = http.request(url, { method: 'POST', headers, agent, timeout: 1500 }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('timeout', () => req.destroy(new Error('请求体未送达')));
      req.on('error', reject);
      if (prefix) req.write(prefix, () => writeCallbacks++);
      req.end(data, 'utf8', () => endCallbacks++);
    });
  }
  const body = JSON.stringify({ id: '测试中文第2集' });
  const direct = () => send('127.0.0.1', '/spider/demo/detail', Buffer.from(body));
  assert.equal(await direct(), 200);
  setupOutbound({ proxy: '', alias: 'example.invalid=test.invalid', bypass: '' });
  assert.equal(await direct(), 200);
  assert.equal(await send('media.invalid', '/play', body), 200);
  setupOutbound({ proxy: '', alias: 'example.invalid=other.invalid', bypass: '' });
  assert.equal(await send('media.invalid', '/retry', '和片尾', '片头'), 200);
  assert.deepEqual(received, [body, body, body, '片头和片尾', '片头和片尾']);
  assert.equal(writeCallbacks, 1);
  assert.equal(endCallbacks, 4);
});
