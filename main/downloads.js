const fs = require('fs');
const path = require('path');
const {randomUUID} = require('crypto');
const {atomic} = require('./profile');

// 任务串行使用网关连续流。链接与请求头仅保存在内存，历史只记文件名和结果。
function initDownloads({session,ipcMain,root,baseURL,downloadsDir}) {
  const file=path.join(root,'downloads.json');
  let current=null, history=[];
  try {
    const past=JSON.parse(fs.readFileSync(file,'utf8'));
    if (Array.isArray(past)) history=past.slice(0,50);
  } catch {}
  const queue=[];
  const save=()=>{try {atomic(file,JSON.stringify(history));} catch {}};
  function end(job,state) {
    if (job!==current) return;
    clearTimeout(job.timer);
    history.unshift({id:job.id,name:job.name,state,bytes:job.bytes,at:Date.now()});
    history=history.slice(0,50);
    current=null;save();setImmediate(next);
  }
  function next() {
    if (current || !queue.length) return;
    const job=current=queue.shift();
    job.timer=setTimeout(()=>end(job,'failed'),120000);
    try {session.downloadURL(job.url);}
    catch {end(job,'failed');}
  }
  session.on('will-download',(event,item)=>{
    const url=new URL(item.getURL());
    if (url.origin!==baseURL() || url.pathname!=='/api/stream/continuous' || !url.searchParams.has('downloadId')) return;
    const job=current;
    if (!job || url.searchParams.get('downloadId')!==job.id) return event.preventDefault();
    clearTimeout(job.timer);
    job.item=item;
    item.setSaveDialogOptions({defaultPath:path.join(downloadsDir,job.name)});
    item.on('updated',()=>{job.bytes=item.getReceivedBytes();});
    item.once('done',(_,state)=>{job.bytes=item.getReceivedBytes();end(job,state);});
  });
  ipcMain.handle('app:downloads',(e,action,payload={})=>{
    if (!e.senderFrame || new URL(e.senderFrame.url).origin!==baseURL()) return [];
    if (action==='add') {
      const url=new URL(payload.url,baseURL());
      if (url.origin!==baseURL() || url.pathname!=='/api/stream' || !/^https?:\/\//.test(url.searchParams.get('url'))) throw Error('视频链接无效');
      const id=randomUUID();
      url.pathname='/api/stream/continuous';
      url.searchParams.set('downloadId',id);
      const name=String(payload.name).replace(/[\\/:*?"<>|\x00-\x1f]/g,'_');
      if (!/\.(mp4|mkv|ts|flv|webm|mov|m4v)$/i.test(name) || name.length>180) throw Error('不支持的文件名');
      queue.push({id,url:url.href,name,bytes:0});
      next();
    } else if (action==='clear') {history=[];save();}
    else if (payload.id && current?.id===payload.id) {
      const item=current.item;
      if (action==='pause') item?.pause();
      if (action==='resume' && item?.canResume()) item.resume();
      if (action==='cancel') {if(item) item.cancel(); else end(current,'cancelled');}
    } else if (action==='cancel') {
      const idx=queue.findIndex(j=>j.id===payload.id);
      if(idx>=0) queue.splice(idx,1);
    }
    const rows=queue.map(({name,id})=>({id,name,state:'queued'}));
    if (current) {
      const {item,name,id,bytes}=current;
      rows.unshift({name,id,bytes,total:item?.getTotalBytes(),state:!item?'waiting':item.isPaused()?'paused':'running'});
    }
    return [...rows,...history];
  });
}
module.exports={initDownloads};
