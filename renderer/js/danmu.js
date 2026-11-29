/**
 * TVBox Win — 弹幕引擎（新增功能）
 * 数据源：内嵌 danmu_api（DandanPlay 兼容）
 *   /danmu/auto?name=&episode=  自动匹配 → XML
 *   /danmusearch/api/search?keyword= → {code, data:{danmuapi:{data:[{Id,Name,cover,source}]}}}
 *   /danmusearch/api/episodes?animeId= → {code, data:[{Key,Name,FileNum}]}
 *   /danmu?id=<Key> → XML（或 {count,comments:[{p,m}]} JSON）
 * 渲染：DOM 节点 + rAF 驱动，滚动/顶部/底部三模式 + 车道分配防重叠
 */

export class DanmuEngine {
  constructor(video, layer) {
    this.video = video;
    this.layer = layer;               // 绝对定位覆盖层
    this.items = [];                  // [{t, mode, text, color}]
    this.ptr = 0;                     // 下一条待发射下标
    this.active = [];                 // 当前在屏节点 [{node, item, ...}]
    this.raf = 0;
    this.lastTick = 0;
    this.enabled = true;
    this.opacity = 1;
    this.scale = 1;
    this.speed = 1;                   // 滚动速度倍率
    this.lastSeekAt = 0;
    this._onVideoEvents = this._onVideoEvents.bind(this);
  }

  // ---------- 数据 ----------
  async loadAuto(name, episode) {
    if (!name) return { count: 0, source: '' };
    const u = `/danmu/auto?name=${encodeURIComponent(name)}` +
      (episode ? `&episode=${encodeURIComponent(episode)}` : '');
    return this._loadFromUrl(u, '自动匹配');
  }

  async loadById(id, label = '') {
    return this._loadFromUrl(`/danmu?id=${encodeURIComponent(id)}`, label || `指定弹幕 #${id}`);
  }

  async _loadFromUrl(url, source) {
    const res = await fetch(url);
    const text = await res.text();
    // 失败响应（404/500 的 HTML 错误页）解析结果为空数组——直接 setItems
    // 会把已加载弹幕清空还报「成功 0 条」，必须报错并保留原弹幕
    if (!res.ok) throw new Error(`HTTP ${res.status}（${source}）`);
    const items = parseDanmuPayload(text);
    // 解析为空（无弹幕/格式不识别）：不清空已加载弹幕，仅回报 0 条
    if (items.length) this.setItems(items);
    return { count: items.length, source };
  }

  setItems(items) {
    this.items = items.sort((a, b) => a.t - b.t);
    this.resetPointer();
  }

  resetPointer() {
    const t = this.video.currentTime || 0;
    this.ptr = lowerBound(this.items, t);
    this.clearActive();
  }

  clearActive() {
    for (const a of this.active) a.node.remove();
    this.active = [];
  }

  // ---------- 控制 ----------
  start() {
    if (this.raf) return;
    this.lastTick = performance.now();
    this.video.addEventListener('seeked', this._onVideoEvents);
    this.video.addEventListener('ratechange', this._onVideoEvents);
    const loop = (now) => {
      this.raf = requestAnimationFrame(loop);
      const dt = Math.min(0.1, (now - this.lastTick) / 1000);
      this.lastTick = now;
      if (!this.enabled) return;
      if (this.video.paused || this.video.seeking) return;   // 暂停时弹幕冻结
      this._emitDue();
      this._advance(dt);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.video.removeEventListener('seeked', this._onVideoEvents);
    this.video.removeEventListener('ratechange', this._onVideoEvents);
    this.clearActive();
  }

  _onVideoEvents() {
    // seek 后重锚：清屏 + 从新时间点继续
    this.lastSeekAt = performance.now();
    this.resetPointer();
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!on) this.clearActive();
    else this.resetPointer();
  }

  // ---------- 发射与移动 ----------
  _emitDue() {
    const t = this.video.currentTime || 0;
    const visible = Math.min(this.items.length, this.ptr + 120);
    while (this.ptr < visible && this.items[this.ptr].t <= t) {
      const item = this.items[this.ptr++];
      if (t - item.t > 0.35) continue;        // 过期（拖动进度后批量到期的丢弃）
      this._spawn(item);
    }
    if (this.ptr >= this.items.length && t < 1) this.ptr = lowerBound(this.items, t);
  }

  _spawn(item) {
    if (this.active.length > 90) return;
    const vh = this.video.clientHeight || 360;
    const fontPx = Math.max(13, Math.min(30, vh * 0.048)) * this.scale;
    const node = document.createElement('div');
    node.className = `danmu dm-${item.mode}`;
    node.textContent = item.text;
    if (item.color) node.style.color = item.color;
    node.style.fontSize = `${fontPx}px`;
    this.layer.appendChild(node);

    const w = node.offsetWidth || 120;
    const h = node.offsetHeight || fontPx * 1.3;

    let lane, extra;
    if (item.mode === 4 || item.mode === 5) {
      lane = this._allocStaticLane(item.mode, h);
      extra = {
        kind: 'static',
        lane,
        life: 6.5,
        age: 0,
        y: item.mode === 5 ? lane.offset : this.layer.clientHeight - lane.offset - h
      };
      node.style.top = `${extra.y}px`;
      node.style.left = '50%';
      node.style.transform = 'translateX(-50%)';
    } else {
      // 高峰限流：超出上限直接丢弃（渲染量恒定，画质优先于完整性）
      if (this.active.filter(a => a.kind === 'scroll').length >= 60) { node.remove(); return; }
      lane = this._allocScrollLane(w);
      extra = {
        kind: 'scroll',
        lane,
        x: this.layer.clientWidth + 8,
        w
      };
      node.style.top = `${lane.offset}px`;
      node.style.left = '0';
      // transform 合成器路径：每帧只写 translate3d（写 left 会触发布局）
      node.style.transform = `translate3d(${extra.x}px,0,0)`;
    }
    this.active.push({ node, item, ...extra });
  }

  _allocScrollLane(w) {
    const vh = this.video.clientHeight || 360;
    const lineH = Math.max(13, Math.min(30, vh * 0.048)) * this.scale * 1.35;
    const maxLanes = Math.max(3, Math.floor(vh * 0.72 / lineH));
    const now = performance.now();
    const speed = Math.max(80, this.layer.clientWidth / 9) * this.speed; // px/s，约 9 秒穿屏
    if (!this._scrollLanes) this._scrollLanes = [];
    const lanes = this._scrollLanes;
    for (let i = 0; i < maxLanes; i++) {
      if (!lanes[i]) lanes[i] = { freeAt: 0, offset: 0 };
      lanes[i].offset = i * lineH + 6;
      if (lanes[i].freeAt <= now) {
        lanes[i].freeAt = now + ((this.layer.clientWidth + w + 8) / speed) * 1000;
        return lanes[i];
      }
    }
    // 全满：复用最早释放的车道（堆叠可接受）
    let best = lanes[0];
    for (const l of lanes) if (l.freeAt < best.freeAt) best = l;
    best.freeAt = now + ((this.layer.clientWidth + w + 8) / speed) * 1000;
    return best;
  }

  _allocStaticLane(mode, h) {
    const vh = this.video.clientHeight || 360;
    const lineH = h + 8;
    const maxLanes = Math.max(2, Math.floor(vh * 0.4 / lineH));
    if (!this._staticLanes) this._staticLanes = [];
    const key = mode === 5 ? 'top' : 'bottom';
    if (!this._staticLanes[key]) this._staticLanes[key] = [];
    const lanes = this._staticLanes[key];
    const now = performance.now();
    for (let i = 0; i < maxLanes; i++) {
      if (!lanes[i]) lanes[i] = { freeAt: 0, offset: 0 };
      lanes[i].offset = i * lineH + 8;
      if (lanes[i].freeAt <= now) {
        lanes[i].freeAt = now + 6500;
        return lanes[i];
      }
    }
    let best = lanes[0];
    for (const l of lanes) if (l.freeAt < best.freeAt) best = l;
    best.freeAt = now + 6500;
    return best;
  }

  _advance(dt) {
    const lw = this.layer.clientWidth;
    for (let i = this.active.length - 1; i >= 0; i--) {
      const a = this.active[i];
      if (a.kind === 'scroll') {
        const speed = Math.max(80, lw / 9) * this.speed;
        a.x -= speed * dt;
        a.node.style.transform = `translate3d(${a.x}px,0,0)`;
        if (a.x + a.w < -20) { a.node.remove(); this.active.splice(i, 1); }
      } else {
        a.age += dt;
        if (a.age >= a.life) { a.node.remove(); this.active.splice(i, 1); }
      }
    }
  }
}

function lowerBound(arr, t) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].t < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * 宽容解析：XML(<d p="t,mode,size,color,...">text</d>) 与
 * JSON({comments:[{p:'t,mode,color,...',m:'text'}]}) 两种格式
 */
export function parseDanmuPayload(text) {
  const out = [];
  if (!text) return out;
  const trimmed = text.trim();
  try {
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const json = JSON.parse(trimmed);
      const comments = Array.isArray(json) ? json : (json.comments || json.data || []);
      for (const c of comments) {
        const t = typeof c.p === 'string' ? parseFloat(c.p.split(',')[0]) : (c.t ?? c.time ?? 0);
        const mode = typeof c.p === 'string' ? parseInt(c.p.split(',')[1], 10) || 1 : (c.mode || 1);
        const text2 = c.m || c.text || '';
        if (text2 && Number.isFinite(t)) out.push({ t, mode, text: text2, color: '' });
      }
      return out;
    }
  } catch (e) { /* fallthrough to XML */ }
  try {
    const doc = new DOMParser().parseFromString(trimmed, 'text/xml');
    for (const d of doc.querySelectorAll('d')) {
      const p = (d.getAttribute('p') || '').split(',');
      const t = parseFloat(p[0]);
      const mode = parseInt(p[1], 10) || 1;
      const colorNum = parseInt(p[3], 10);
      const txt = d.textContent || '';
      if (Number.isFinite(t) && txt.trim()) {
        out.push({ t, mode, text: txt.trim(), color: colorNum ? decToHex(colorNum) : '' });
      }
    }
  } catch (e) { /* give up */ }
  return out;
}

function decToHex(n) {
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return `rgb(${r},${g},${b})`;
}
