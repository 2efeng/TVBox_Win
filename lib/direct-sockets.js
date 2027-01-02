'use strict';
const net = require('node:net');
const {loopback, managed} = require('./network-paths');

// HTTP agents, TLS, built-in fetch and raw TCP ultimately create a net.Socket.
// Enforce the binding again here for custom agents, pinned lookups, IP literals,
// streaming uploads and methods that are intentionally never replayed.
function boundOptions(paths, options) {
  if (options.path || !options.host) return options; // named pipe or local TCP
  const host = String(options.host).replace(/^\[|\]$/g,'');
  if (loopback(host)) {
    if (/^localhost\.?$/i.test(host)) return {...options, host:options.family===6?'::1':'127.0.0.1'};
    return options;
  }
  if (paths.mode==='smart' && options[managed]) return options;
  const routes = paths.plan(host);
  const route = routes.find(r=>r.kind==='interface' && r.address===options.localAddress)
    || routes.find(r=>r.kind==='interface' && r.family===options.family)
    || routes[0];
  if (paths.mode==='smart' && route?.kind==='system') return options;
  if (route?.kind!=='interface' && !(paths.mode==='smart' && route?.kind==='virtual')) {
    // net.Socket reports lookup errors asynchronously, including for a denied
    // numeric address. Do not let a literal skip the failing lookup.
    return {...options,host:'unavailable.invalid', localAddress:undefined,autoSelectFamily:false,
      lookup:(_host,_opts,cb)=>process.nextTick(cb,Object.assign(
        Error('无可用物理网卡或目标为虚拟地址，已禁止回退到 TUN'),{code:'ENETUNREACH'}))};
  }
  return {...options,...paths.options(route),host};
}

function installDirectSockets(paths) {
  const connect=net.Socket.prototype.connect;
  net.Socket.prototype.connect=function(...args) {
    const [options,cb]=Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
    return connect.call(this,boundOptions(paths,options),cb);
  };
}

module.exports={installDirectSockets,boundOptions};
