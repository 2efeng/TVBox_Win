'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const http = require('node:http');
const net = require('node:net');
const {once} = require('node:events');
const {execFileSync} = require('node:child_process');
const {network,NetworkPaths,networkMode,resolveBound} = require('../lib/network-paths');
const {boundOptions} = require('../lib/direct-sockets');
const {needsGateway} = require('../main/gateway/outbound');

const adapter={address:'192.0.2.9',family:4,servers:['192.0.2.53'],name:'Ethernet'};
const adapter6={address:'2001:db8::2',family:6,servers:['2001:db8::3'],name:'Ethernet'};

test('进程启动前启用的 HTTP、HTTPS 和 fetch 环境代理不能越过直连限制',()=>{
  const script = `
    const {network}=require('./lib/network-paths');
    network.mode='direct';
    network.physical=()=>[];
    require('./lib/proxy-preload').setupOutbound();
    const request=protocol=>new Promise(resolve=>{
      require(protocol).get(protocol+'://test.invalid/',()=>resolve('response')).on('error',e=>resolve(e.code));
    });
    Promise.all([request('http'),request('https'),
      fetch('https://test.invalid/').then(()=> 'response',e=>e.cause?.code)
    ]).then(results=>console.log(results.join(',')));
  `;
  const result=execFileSync(process.execPath,['-e',script],{
    cwd:require('node:path').resolve(__dirname,'..'),encoding:'utf8',windowsHide:true,timeout:10000,
    env:{...process.env, NODE_USE_ENV_PROXY:'1',NO_PROXY:'localhost',
      HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'}
  });
  assert.equal(result.trim(),'ENETUNREACH,ENETUNREACH,ENETUNREACH');
});

test('首次安装、未保存模式和无效值默认物理优先，保留主动选择的严格模式',()=>{
  for (const mode of [null,undefined,'','bad','smart']) assert.equal(networkMode(mode),'smart');
  assert.equal(networkMode('direct'),'direct');
  const physical=()=>[adapter,adapter6];
  const kinds=mode=>new NetworkPaths({mode,physical}).plan('cdn.example').map(p=>p.kind);
  assert.deepEqual(kinds('direct'),['interface','interface']);
  assert.deepEqual(kinds('smart').slice(0,3),['interface','interface','system']);
  assert.deepEqual(kinds('system'),['system']);
});

test('严格直连不继承代理，不允许虚拟目标或跨地址族回退，拔线或探测失败时丢弃旧网卡',()=>{
  let now=0, rows=[adapter];
  const paths=new NetworkPaths({mode:'direct',now:()=>now,physical:()=>rows});
  paths.manual='http://127.0.0.1:7897';
  for(const host of ['media.example','203.0.113.1','192.168.1.3','test.lan']) {
    assert.deepEqual(paths.plan(host).map(p=>p.id),[adapter.address]);
  }
  for(const host of ['198.18.0.1','198.19.12.1','[::ffff:c612:1]','[2001:db8::3]']) {
    assert.equal(paths.plan(host)[0].kind,'blocked');
  }
  for(const host of ['','localhost','127.0.0.1','[::1]']) assert.equal(paths.plan(host)[0].kind,'system');
  const first=paths.plan('video.example')[0];
  paths.accept('video.example',first);
  now+=3100; rows=[];
  assert.throws(()=>paths.options(paths.plan('video.example')[0]),/物理网卡/);
  now+=3100; rows=[adapter6];
  assert.equal(paths.plan('video.example')[0].address,adapter6.address);
  now+=3100; paths.physical=()=>{throw Error('unavailable');};
  assert.equal(paths.plan('video.example')[0].kind,'blocked');
});

test('物理 DNS 不可用或仅有 Fake-IP 时不调用系统解析',async t=>{
  const system=t.mock.method(dns.promises,'lookup',async()=>[{address:'198.18.0.3'}]);
  const bind=t.mock.method(dns.promises.Resolver.prototype,'setLocalAddress',()=>{});
  t.mock.method(dns.promises.Resolver.prototype,'resolve4',async()=>[{address:'198.18.0.9'}]);
  for(const servers of [[],['198.18.0.2'],adapter.servers]) {
    await assert.rejects(resolveBound('cdn.example',{...adapter,servers,strict:true}),{code:'ENOTFOUND'});
  }
  assert.equal(system.mock.callCount(),0);
  assert.deepEqual(bind.mock.calls[0].arguments,[adapter.address]);
});

test('套接字层覆盖自定义解析与虚拟源地址，保留管道、回环和已选物理网卡',async()=>{
  const paths=new NetworkPaths({mode:'direct',physical:()=>[adapter,adapter6],
    resolve:async()=>[{address:'203.0.113.2'}]});
  const pipe={path:'\\\\.\\pipe\\TVBoxWin-test'};
  assert.equal(boundOptions(paths,pipe),pipe);
  assert.equal(boundOptions(paths,{host:'localhost'}).host,'127.0.0.1');
  const options=boundOptions(paths,{host:'cdn.example',lookup:()=>assert.fail(),localAddress:'198.18.0.1'});
  assert.equal(options.localAddress,adapter.address);
  assert.equal(options.autoSelectFamily,false);
  assert.equal(await new Promise((resolve,reject)=>options.lookup('cdn.example',{},(e,ip)=>e?reject(e):resolve(ip))),'203.0.113.2');
  assert.equal(boundOptions(paths,{host:'cdn.example',localAddress:adapter6.address}).localAddress,adapter6.address);
});

test('严格直连的失效路径拒绝 GET、PUT、fetch、裸 TCP 和直接 IP，保留回环和 HLS 网关',async t=>{
  const original=net.Socket.prototype.connect;
  const clients=[http,require('node:https')].map(client=>({client,request:client.request,get:client.get}));
  t.after(()=>{
    net.Socket.prototype.connect=original;
    for(const {client,request,get} of clients) Object.assign(client,{request,get});
  });
  network.mode='direct';
  network.physical=()=>[];
  require('../lib/proxy-preload').setupOutbound();
  assert(needsGateway('public.example'));
  assert(needsGateway('192.168.0.2'));
  const error=async req=>assert.equal((await once(req,'error'))[0].code,'ENETUNREACH');
  await error(http.get('http://site.invalid/'));
  const put=http.request('http://198.18.1.1/',{method:'PUT',lookup:()=>assert.fail()});
  put.end('test');
  await error(put);
  await error(net.connect(80,'192.0.2.1'));
  await assert.rejects(fetch('https://cdn.invalid/'),e=>e.cause?.code==='ENETUNREACH');
  const server=http.createServer((_req,res)=>res.end('ok'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  const response=await fetch('http://127.0.0.1:'+server.address().port);
  assert.equal(await response.text(),'ok');
});
