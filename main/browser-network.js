'use strict';
const http = require('node:http');
const https = require('node:https');
const {Readable} = require('node:stream');
const {network, networkMode} = require('../lib/network-paths');

// Freeze the policy for this process tree. No connection pool, open player or
// engine can survive a switch from automatic routing to strict direct mode.
function configure(app, value) {
  network.mode = networkMode(value);
  if (network.mode!=='system') {
    // Only protocol handlers below can go out. Unhandled Chromium networking
    // (including speculative connections) has no usable route, even for IPs.
    app.commandLine.appendSwitch('disable-background-networking');
    app.commandLine.appendSwitch('disable-quic');
    app.commandLine.appendSwitch('dns-prefetch-disable');
    app.commandLine.appendSwitch('force-webrtc-ip-handling-policy','disable_non_proxied_udp');
    app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND, EXCLUDE localhost');
    app.commandLine.appendSwitch('proxy-server','http://tvbox-blocked.invalid:80');
    require('../lib/proxy-preload').setupOutbound();
  }
  return network.mode;
}

// Keep remote resources on their original origin. In particular, do not
// serve untrusted HTML or scripts under the privileged tvbox://app origin.
const hopHeaders = ['connection','keep-alive','proxy-authenticate','proxy-authorization',
  'upgrade','te','trailer','transfer-encoding'];
function remote(request) {
  const url = new URL(request.url);
  const client = url.protocol==='https:' ? https : http;
  const headers = Object.fromEntries(request.headers);
  for (const name of [...hopHeaders,'host','content-length']) delete headers[name];
  headers['accept-encoding']='identity';
  return new Promise((resolve,reject)=>{
    const req=client.request(url,{method:request.method,headers,signal:request.signal},res=>{
      const out={...res.headers};
      for (const name of hopHeaders) delete out[name];
      const empty=request.method==='HEAD' || [204,205,304].includes(res.statusCode);
      if (empty) res.resume();
      try {
        resolve(new Response(empty ? null : Readable.toWeb(res,{strategy:{highWaterMark:4}}),
          {status:res.statusCode,headers:out}));
      } catch (error) { res.destroy(); reject(error); }
    });
    req.on('error',reject);
    req.setTimeout(30000,()=>req.destroy(Error('网络请求超时')));
    if (request.body) Readable.fromWeb(request.body).on('error',e=>req.destroy(e)).pipe(req);
    else req.end();
  }).catch(error=>{
    if (!request.signal.aborted) console.debug('[Network] 请求失败',error.code || error.name);
    return new Response(null,{status:502});
  });
}

function install(session) {
  if (!['direct','smart'].includes(network.mode)) return;
  for (const scheme of ['http','https']) session.protocol.handle(scheme,remote);
}

module.exports={configure,install};
