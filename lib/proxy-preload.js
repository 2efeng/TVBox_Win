'use strict';
// 后端包直接调用 Node HTTP API。媒体网关自己验证响应体并选路，用 managed 避免两层重试。
const http = require('node:http');
const https = require('node:https');
const { network, external, managed, retryStatus } = require('./network-paths');
const transient = new Set(['ECONNRESET','ECONNREFUSED','EPIPE','EPROTO','ETIMEDOUT','EHOSTUNREACH',
  'ENETUNREACH','EADDRNOTAVAIL','EAI_AGAIN','ENOTFOUND']);
let installed = false;

function install(mod) {
  const original = mod.request;
  mod.request = function (...args) {
    const first = args[0];
    const url = typeof first === 'string' ? new URL(first) : first instanceof URL ? first : null;
    const options = (url ? typeof args[1] === 'object' && args[1] : first) || {};
    const host = String(options.hostname || options.host || url?.hostname || '').toLowerCase();
    const method = String(options.method || 'GET').toUpperCase();
    const read = method === 'GET' || method === 'HEAD';
    if (options[managed] || options.socketPath || options.localAddress || options.lookup ||
        !external(host) || (!read && method !== 'POST') || options.body?.pipe)
      return original.apply(this,args);

    network.checkProxy();
    const paths = network.plan(host);
    const create = route => {
      const opts = { ...options, ...network.options(route,mod===https) };
      return url ? original.call(mod,url,opts) : original.call(mod,opts);
    };
    let index = 0;
    const req = create(paths[index]);
    const callback = args.at(-1);
    if (typeof callback === 'function') req.once('response', callback);
    let active = req, cancelled = false, received = false, ended = false;
    let size = 0, writes = [];
    const emit = req.emit.bind(req);
    const write = req.write.bind(req), end = req.end.bind(req);
    const destroy = req.destroy.bind(req), abort = req.abort.bind(req);

    function retry() {
      let next;
      try { next = create(paths[++index]); } catch (error) { return emit('error',error); }
      active = next;
      watch(next);
      for (const pair of writes) next.write(...pair);
      if (ended) next.end();
      return true;
    }
    function watch(current) {
      // 网关请求自己计时。其他读取的 DNS、握手和首字节都占用本轮预算。
      const timer = read && setTimeout(() => {
        if (active !== current || received || cancelled) return;
        const error = Object.assign(Error('等待上游响应超时'),{code:'ETIMEDOUT'});
        if (current === req) destroy(error);
        else current.destroy(error);
      }, index + 1 < paths.length ? 5000 : (options.timeout || 15000));
      if (timer) timer.unref();
      current.emit = function (event, ...values) {
        if (timer && ['response','error','close'].includes(event)) clearTimeout(timer);
        if (active !== current) return true;
        const arg = values[0];
        const canRetry = !cancelled && !received && !options.signal?.aborted && writes &&
          index + 1 < paths.length;
        if (event === 'timeout' && read && canRetry) {
          clearTimeout(timer);
          network.reject(host,paths[index]);
          const result = retry();
          if (current === req) destroy();
          else current.destroy();
          return result;
        }
        if (event === 'response') {
          if (read && retryStatus(arg.statusCode)) {
            network.reject(host,paths[index]);
            if (canRetry) {
              arg.destroy();
              return retry();
            }
          } else if (arg.statusCode >= 200 && arg.statusCode < 300) {
            network.accept(host,paths[index]);
          }
          received = true;
          writes = null;
        } else if (event === 'error' && !received && !cancelled && transient.has(arg?.code)) {
          network.reject(host,paths[index]);
          // 保留已有 POST 快失败单次重试，绝不按响应状态重复提交写请求。
          if (canRetry && (read || (index===0 && ['ECONNRESET','ECONNREFUSED','EPIPE','EPROTO'].includes(arg.code))))
            return retry();
        }
        return emit(event,...values);
      };
    }
    watch(req);
    function record([data, encoding]) {
      if (!writes || data == null || typeof data === 'function') return;
      const enc = typeof encoding === 'string' ? encoding : undefined;
      size += Buffer.byteLength(data, enc);
      if (size > 8 * 1024 * 1024) { writes = null; return; }
      writes.push([data, enc]);
    }
    req.write = (...args) => { record(args); return active === req ? write(...args) : active.write(...args); };
    req.end = (...args) => {
      record(args);
      ended = true;
      return active === req ? end(...args) : active.end(...args);
    };
    req.destroy = (...args) => {
      cancelled = true;
      return active === req ? destroy(...args) : active.destroy(...args);
    };
    req.abort = () => { cancelled = true; return active === req ? abort() : active.abort(); };
    return req;
  };
  mod.get = function (...args) {
    const req = mod.request(...args);
    req.end();
    return req;
  };
}
function setupOutbound() {
  if (installed) return;
  installed = true;
  network.checkProxy();
  install(http);
  install(https);
}
module.exports = { setupOutbound };
if (process.env.TVBOX_ENGINE_PIPE && process.env.TVBOX_PRELOAD_AUTOSTART !== '0') setupOutbound();
