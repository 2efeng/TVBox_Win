'use strict';

// Pick a connection before handing the socket to the HTTP client. A request
// body (including a cloud save or delete) must never be sent a second time.
const http = require('node:http');
const https = require('node:https');
const {loopback, managed} = require('./network-paths');
const unavailable = new Set(['ENETDOWN','ENETUNREACH','EHOSTDOWN','EHOSTUNREACH','EADDRNOTAVAIL',
  'EADDRINUSE','EAFNOSUPPORT','ENOTFOUND','EAI_AGAIN','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED','ECONNRESET','EACCES','EPIPE']);

function connect(paths, options, open, done) {
  const host=options.host;
  const routes=paths.plan(host);
  let index=0;
  let retried=false;
  function attempt() {
    const route=routes[index++];
    const last=index===routes.length;
    const timeout=last ? 10000 : Math.min(retried ? 5000 : 3000, Math.floor(12000/routes.length));
    const opts={...options,...paths.options(route)};
    // Explicit fallbacks must not retain a previous NIC's bind address.
    if (route.kind==='system') delete opts.localAddress;
    open(opts,timeout,(error,socket)=>{
      if (error) {
        paths.reject(host,route);
        if (!last && unavailable.has(error.code) && !options.signal?.aborted) {
          // A lost handshake in a burst of covers or parallel ranges is not
          // evidence that the physical network is down. Retry before sending
          // any bytes. A NIC change clears the recent-success window.
          const leavingHardware=route.kind==='interface' && routes[index].kind!=='interface';
          const hardDown=['ENETDOWN','ENETUNREACH','EADDRNOTAVAIL','EAFNOSUPPORT'].includes(error.code);
          if (leavingHardware && !hardDown && paths.physicalUntil>paths.now()) {
            if (retried) return done(error);
            retried=true;
            index=0;
          }
          return attempt();
        }
        return done(error);
      }
      paths.accept(host,route);
      done(null,socket,route);
    });
  }
  attempt();
}

function installAgent(paths, client) {
  const proto=client.Agent.prototype;
  const create=proto.createConnection;
  const keep=proto.keepSocketAlive;
  const fallback=new WeakSet();
  proto.keepSocketAlive=function(socket) {
    return !fallback.has(socket) && keep.call(this,socket);
  };
  proto.createConnection=function(options,cb) {
    if (!cb || !options.host || options.path || loopback(options.host) || options[managed])
      return create.apply(this,arguments);
    connect(paths,options,(opts,timeout,next)=>{
      let socket;
      try { socket=create.call(this,opts); } catch (error) { return next(error); }
      const ready=client===https ? 'secureConnect' : 'connect';
      const timer=setTimeout(()=>socket.destroy(Object.assign(Error('连接超时'),{code:'ETIMEDOUT'})),timeout);
      timer.unref();
      function finish(error) {
        clearTimeout(timer);
        socket.off('error',finish);
        socket.off(ready,finish);
        next(error,socket);
      }
      socket.once('error',finish);
      socket.once(ready,finish);
    }, (err,socket,route)=>{
      if (socket && route.kind!=='interface') fallback.add(socket);
      cb(err,socket);
    });
  };
}

function installAdaptive(paths) {
  installAgent(paths,http);
  installAgent(paths,https);
  // AliDrive and other fetch callers use Undici rather than http.Agent.
  // No persistent fallback pool: a new request rechecks physical interfaces.
  const {Agent,buildConnector,setGlobalDispatcher}=require('undici');
  setGlobalDispatcher(new Agent({pipelining:0,connect(opts,cb) {
    const host=opts.hostname.replace(/^\[|\]$/g,'');
    if (loopback(host)) return buildConnector({})(opts,cb);
    connect(paths,{host},(bound,timeout,next)=>{
      const {host:unused,localAddress,...settings}=bound;
      buildConnector({...settings,timeout})({...opts,localAddress},next);
    },cb);
  }}));
}

module.exports={installAdaptive,connect};
