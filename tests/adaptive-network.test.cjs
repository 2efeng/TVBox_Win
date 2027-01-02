'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const http=require('node:http');
const {network,NetworkPaths}=require('../lib/network-paths');
const {connect}=require('../lib/adaptive-network');
const {streamURL}=require('../main/gateway/runtime');
const {fetch:pipe,base}=require('./pipe-fixture.cjs');
const first={family:4,address:'127.0.0.2',servers:[]};
const second={...first,address:'127.0.0.3'};
const virtual={...first,address:'127.0.0.4',virtual:true};

test('多网卡先耗尽物理路径，虚拟出口不抢占恢复后的物理网卡，不因证书错误换路',async()=>{
  let now=100;
  const paths=new NetworkPaths({mode:'smart',now:()=>now,physical:()=>[virtual,first,second]});
  const attempted=[];
  const run=(failures,code='EHOSTUNREACH')=>new Promise((resolve,reject)=>{
    attempted.length=0;
    connect(paths,{host:'test.example'},(options,timeout,next)=>{
      attempted.push(options.localAddress);
      if (attempted.length<=failures) return next(Object.assign(Error('offline'),{code}));
      next(null,{});
    },(error,socket,route)=>error?reject(error):resolve(route.kind));
  });
  assert.equal(await run(2),'virtual');
  assert.deepEqual(attempted,[first.address,second.address,virtual.address]);
  assert.equal(await run(0),'interface');
  assert.equal(attempted[0],first.address);
  assert.equal(await run(2,'ETIMEDOUT'),'interface');
  assert.deepEqual(attempted,[first.address,second.address,first.address]);
  await assert.rejects(run(5,'ETIMEDOUT'),{code:'ETIMEDOUT'});
  assert.deepEqual(attempted,[first.address,second.address,first.address,second.address]);
  now+=13000;
  assert.equal(await run(3),'system');
  assert.equal(attempted[3],undefined);
  await assert.rejects(run(1,'CERT_HAS_EXPIRED'),{code:'CERT_HAS_EXPIRED'});
  assert.equal(attempted.length,1);
  assert.deepEqual(new NetworkPaths({mode:'direct',physical:()=>[virtual]}).plan('test.example').map(p=>p.kind),['blocked']);
});

test('真实 TCP 连接验证来源地址、断网回退、恢复、HTTP 拒绝、跳转、预加载和 HLS URI',async t=>{
  let mode='ok';
  const events=[];
  network.mode='smart';
  network.physical=()=>mode==='none'?[]:[first,virtual];
  network.resolve=async(host,route)=>{
    assert.match(host,/^(?:cdn|live)\.example$/);
    if (mode==='offline' && !route.virtual) throw Object.assign(Error('disconnected'),{code:'ENETUNREACH'});
    return [{address:'127.0.0.1'}];
  };
  function change(value){mode=value;network.nextCheck=0;network.answers.clear();}
  require('../lib/proxy-preload').setupOutbound();
  const server=http.createServer(async(req,res)=>{
    const data=[];
    for await(const chunk of req)data.push(chunk);
    events.push([req.url,req.socket.remoteAddress,Buffer.concat(data).toString()]);
    res.setHeader('connection','close');
    if(req.url==='/forbidden')return res.writeHead(403).end('denied');
    if(req.url==='/redirect')return res.writeHead(302,{location:target+'/seg.ts'}).end();
    if(req.url==='/live.m3u8')return res.end('#EXTM3U\n#EXT-X-MAP:URI=init.mp4\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:5,\nseg.ts\n');
    res.end('bytes');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const target='http://cdn.example:'+server.address().port;
  const gateway=require('../main/server');
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tvbox-route-'));
  t.after(()=>{
    gateway.stopServer();
    server.close();server.closeAllConnections();
    if (path.dirname(root)===os.tmpdir() && /^tvbox-route-\w{6}$/.test(path.basename(root)))
      fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  await gateway.startServer({dataRoot:root});
  const get=async(path,flags='')=>pipe(streamURL(target+path,'{}')+flags,{signal:AbortSignal.timeout(5000)});
  const denied=await get('/forbidden');
  assert.equal(denied.status,403);
  await denied.text();
  assert.deepEqual(events,[['/forbidden',first.address,'']]);
  const body=await (await get('/live.m3u8','&hls=playlist')).text();
  const urls=[...body.matchAll(/\/api\/stream\?[^"\s]+/g)].map(m=>m[0]);
  assert.equal(urls.length,3,body);
  for(const url of urls)assert.equal(await (await pipe(base+url)).text(),'bytes');
  assert.equal(await (await get('/redirect','&preread=1&hls=asset')).text(),'bytes');
  assert(events.every(([,addr])=>addr===first.address));
  change('offline');
  assert.equal(await (await get('/seg.ts','&preread=1&hls=asset')).text(),'bytes');
  assert.equal(events.at(-1)[1],virtual.address);
  const post=()=>fetch(target+'/account',{method:'POST',body:'fixture',signal:AbortSignal.timeout(4000)}).then(r=>r.text());
  assert.equal(await post(),'bytes');
  assert.deepEqual(events.at(-1),['/account',virtual.address,'fixture']);
  change('ok');
  await post();
  assert.deepEqual(events.at(-1),['/account',first.address,'fixture']);
  assert.equal(events.filter(([p])=>p==='/account').length,2);
  assert.equal(await (await get('/seg.ts','&hls=asset')).text(),'bytes');
  assert.equal(events.at(-1)[1],first.address);
});
