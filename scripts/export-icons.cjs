// 用开发依赖中的 Electron 渲染原始 SVG。手动运行 electron scripts/export-icons.cjs。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assets = path.resolve(__dirname, '../renderer/assets');
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 192, 256, 512];

// ICO 文件以同一 SVG 的多组原生像素尺寸 PNG 作为图像数据。
function ico(frames) {
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  const data = frames.map(({ size, png }, i) => {
    const entry = 6 + i * 16;
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
    return png;
  });
  return Buffer.concat([header, ...data]);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await win.loadURL('about:blank');
  const svg = fs.readFileSync(path.join(assets, 'tvbox.svg')).toString('base64');
  const render = async (source, widths) => {
    const img = new Image();
    img.src = 'data:image/svg+xml;base64,' + source;
    await img.decode();
    const canvas = document.createElement('canvas');
    return widths.map(size => {
      canvas.width = canvas.height = size;
      canvas.getContext('2d').drawImage(img, 0, 0, size, size);
      return canvas.toDataURL().split(',')[1];
    });
  };
  const result = await win.webContents.executeJavaScript('(' + render + ')("' + svg + '",[' + sizes + '])');
  const frames = sizes.map((size, i) => ({ size, png: Buffer.from(result[i], 'base64') }));
  for (const {size, png} of frames) {
    if ([16, 32, 192, 256, 512].includes(size)) {
      fs.writeFileSync(path.join(assets, (size < 192 ? 'tray-' : 'icon-') + size + '.png'), png);
    }
  }
  fs.writeFileSync(path.join(assets, 'icon.ico'), ico(frames.filter(f => f.size <= 256)));
  fs.writeFileSync(path.join(assets, 'favicon.ico'), ico(frames.filter(f => [16, 32, 48].includes(f.size))));
  app.quit();
}).catch(e => { console.error(e); app.exit(1); });
