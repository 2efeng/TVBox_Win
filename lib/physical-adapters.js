'use strict';

// Windows x64. Read the adapter's own addresses and DNS servers together. TUN,
// Hyper-V and VPN adapters may have both a MAC and a default route.
const net = require('node:net');
const koffi = require('koffi');
const ip = koffi.load('iphlpapi.dll');
const adapters = ip.func('uint32_t GetAdaptersAddresses(uint32_t, uint32_t, void *, void *, uint32_t *)');
const getIf = ip.func('uint32_t GetIfEntry2(void *)');

// Prefixes of IP_ADAPTER_ADDRESSES_LH and MIB_IF_ROW2, through the last
// field we use. Keep pointers inside the GetAdaptersAddresses buffer.
const adapter = koffi.struct({
  length:'uint32', index:'uint32', next:'uintptr_t', name:'uintptr_t',
  unicast:'uintptr_t', anycast:'uintptr_t', multicast:'uintptr_t', dns:'uintptr_t',
  suffix:'uintptr_t', description:'uintptr_t', friendly:'uintptr_t',
  mac:'uint8[8]', macLength:'uint32', flags:'uint32', mtu:'uint32', type:'uint32',
  status:'uint32', ipv6Index:'uint32', zones:'uint32[16]', prefix:'uintptr_t',
  tx:'uint64', rx:'uint64', wins:'uintptr_t', gateways:'uintptr_t',
  metric4:'uint32', metric6:'uint32'
});
const row = koffi.struct({
  luid:'uint64', index:'uint32', guid:'uint8[16]', alias:'uint16[257]', description:'uint16[257]',
  macLength:'uint32', mac:'uint8[32]', permanent:'uint8[32]', mtu:'uint32',
  type:'uint32', tunnel:'uint32', media:'uint32', physical:'uint32', access:'uint32',
  direction:'uint32', flags:'uint8', status:'uint32'
});
function hardware(index) {
  const info = Buffer.alloc(2048); // Full MIB_IF_ROW2 includes counters after status.
  info.writeUInt32LE(index, koffi.offsetof(row,'index'));
  if (getIf(info)) return false;
  const {flags,status} = koffi.decode(info,row);
  return status === 1 && (flags & 1) !== 0 && !(flags & 0x82); // HardwareInterface, no FilterInterface or EndPointInterface
}
function physicalAdapters(includeVirtual=false) {
  const size = new Uint32Array([16384]);
  let data, result;
  for (let i=0; i<3 && size[0]<=8*1024*1024; i++) {
    data = Buffer.alloc(size[0]);
    result = adapters(0, 0x80 | 2 | 4, null, data, size);
    if (result !== 111) break; // ERROR_BUFFER_OVERFLOW
  }
  if (result !== 0) throw Error('无法读取 Windows 网卡配置');
  const base = BigInt(koffi.address(data));
  function at(ptr, length) {
    const offset = Number(BigInt(ptr)-base);
    if (offset<0 || offset+length>data.length) throw Error('网卡数据无效');
    return data.subarray(offset);
  }
  function addresses(ptr) {
    const ips=[];
    for (let i=0; ptr && i<512; ++i) {
      // IP_ADAPTER_{UNICAST,DNS_SERVER,GATEWAY}_ADDRESS share this prefix.
      const item=at(ptr,32);
      ptr=item.readBigUInt64LE(8);
      const p=item.readBigUInt64LE(16);
      if (!p) continue;
      const addr=at(p,8);
      if (addr.readUInt16LE()===2) ips.push([...addr.subarray(4,8)].join('.'));
      if (addr.readUInt16LE()===23 && addr.length>=28) {
        const parts=Array.from({length:8},(_,j)=>addr.readUInt16BE(8+j*2).toString(16));
        ips.push(new URL('http://['+parts.join(':')+']/').hostname.slice(1,-1));
      }
    }
    return ips;
  }
  const paths=[];
  for (let ptr=base, n=0; ptr && n<512; ++n) {
    const nic=koffi.decode(at(ptr,koffi.sizeof(adapter)),adapter);
    ptr=nic.next;
    if (nic.length<koffi.sizeof(adapter) || nic.status!==1 || nic.type===24) continue;
    const virtual=!hardware(nic.index || nic.ipv6Index);
    if (virtual && !includeVirtual) continue;
    const dns=addresses(nic.dns);
    const gateways=addresses(nic.gateways);
    const name=nic.friendly ? at(nic.friendly,2).toString('utf16le',0,512).split('\0')[0] : '';
    for(const address of addresses(nic.unicast)) {
      const family=net.isIP(address);
      if (!family || /^(?:0\.|127\.|169\.254\.|198\.(?:18|19)\.|fe[89ab]|::)/i.test(address)) continue;
      const servers=dns.filter(ip=>net.isIP(ip)===family && !/^(?:0\.|127\.|198\.(?:18|19)\.|::|fec0:)/i.test(ip));
      const gateway=gateways.some(ip=>net.isIP(ip)===family);
      // Skip host-only switches. The Windows route handles point-to-point
      // tunnels (including Fake-IP) without guessing their DNS addresses.
      if (virtual && !gateway) continue;
      paths.push({name,address,family,servers,metric:nic['metric'+family],gateway,virtual});
    }
  }
  return paths.sort((a,b)=>Number(a.virtual)-Number(b.virtual) ||
    Number(b.gateway)-Number(a.gateway) || a.family-b.family || a.metric-b.metric);
}

module.exports={physicalAdapters};
