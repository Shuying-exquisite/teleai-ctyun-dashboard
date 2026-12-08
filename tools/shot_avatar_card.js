'use strict';
// 仅用于视觉确认：打开「修改密码」弹窗里的头像卡片，填充示例链接后截图（不登录、不改数据）
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9338;
const OUT = process.argv[2] || path.join(__dirname, 'avatar-card.png');

const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1100,900', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-shot'), 'about:blank'], { stdio: 'ignore' });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
    let d = ''; res.on('data', c => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  let tabs = null;
  for (let i = 0; i < 40; i++) { try { tabs = await getJson('/json/list'); break; } catch (e) { await sleep(250); } }
  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  const send = (m, p) => new Promise(r => { const mid = ++id; pending.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p })); });
  ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
  await new Promise(r => ws.on('open', r));
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 2, mobile: false });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(4000);

  // 只显示头像卡片：把弹窗打开、隐藏无关字段，方便截图
  const rect = await send('Runtime.evaluate', {
    expression: `(async () => {
      const modal = document.getElementById('change-pwd-modal');
      modal.classList.remove('hidden');
      const card = document.querySelector('.avatar-card');
      // 隐藏弹窗里其它表单组，只留头像卡片
      [...modal.querySelectorAll('.form-group')].forEach(g => { if (!g.classList.contains('avatar-card')) g.style.display = 'none'; });
      // 模拟"上传本地图片"：取内置图当作用户选中的文件，演示上传后的完整状态
      await (async () => {
        const resp = await fetch('/static/avatars/2.jpg');
        const blob = await resp.blob();
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'avatar.jpg', { type: 'image/jpeg' }));
        const input = document.getElementById('avatar-file-input');
        input.files = dt.files;
        await onAvatarFileSelected(input);
      })();
      const r = card.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
    })()`, returnByValue: true, awaitPromise: true
  });
  const box = JSON.parse(rect.result.value);
  await sleep(2200); // 等图片加载与提示文案更新

  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: box.x - 12, y: box.y - 12, width: box.w + 24, height: box.h + 24, scale: 2 }
  });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('saved:', OUT);
  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); child.kill(); process.exit(1); });
