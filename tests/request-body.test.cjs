const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { once } = require('node:events');

process.env.TVBOX_PRELOAD_AUTOSTART = '0';
process.env.TVBOX_OUTBOUND_PROXY = 'off';
const { setupOutbound } = require('../lib/proxy-preload');
const { network } = require('../lib/network-paths');

test('后端 GET 的超时、拒绝响应与恢复只交付一次，POST 的 403 不重放', async t=>{
  const addresses = ['192.0.2.15','192.0.2.16'];
  t.mock.method(network,'inspect',()=>({interfaces:addresses.map(address=>({address,family:4})),servers:[]}));
  network.nextCheck = 0;
  const attempts = [];
  const server = http.createServer((req,res)=>{
    if (req.method==='POST') return res.writeHead(403).end('no');
    if (attempts.length===1) return;
    if (attempts.length===2) return res.writeHead(503).end('try again');
    res.end('ok');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const agent = new http.Agent({keepAlive:false});
  agent.createConnection = opts=>{
    attempts.push(opts.localAddress || 'system');
    return net.connect(server.address().port,'127.0.0.1');
  };
  t.after(()=>{
    network.nextCheck=0;
    agent.destroy();
    server.closeAllConnections();
    server.close();
  });
  setupOutbound();
  let count = 0;
  const send = method=>new Promise((resolve,reject)=>{
    const request = http.request('http://site.example/data',{agent,method,timeout:140},res=>{
      count++;
      res.resume();
      res.on('end',()=>resolve(res.statusCode));
    });
    request.on('error',reject);
    request.on('timeout',()=>request.destroy(Error('timeout')));
    request.end();
  });
  assert.equal(await send('GET'),200);
  assert.deepEqual(attempts,['system',...addresses]);
  assert.equal(await send('POST'),403);
  assert.equal(attempts.length,4);
  assert.equal(count,2);
});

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
  setupOutbound();
  assert.equal(await direct(), 200);
  assert.equal(await send('media.invalid', '/play', body), 200);
  setupOutbound();
  assert.equal(await send('media.invalid', '/retry', '和片尾', '片头'), 200);
  assert.deepEqual(received, [body, body, body, '片头和片尾', '片头和片尾']);
  assert.equal(writeCallbacks, 1);
  assert.equal(endCallbacks, 4);
});
