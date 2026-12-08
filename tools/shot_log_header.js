'use strict';
// 仅视觉确认：强制显示日志面板，截取头部工具条（含 contenteditable 搜索框）
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9339;
const OUT = process.argv[2] || path.join(__dirname, 'log-header.png');
const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1200,900', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-loghdr'), 'about:blank'], { stdio: 'ignore' });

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
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 2, mobile: false });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(3500);

  const rect = await send('Runtime.evaluate', {
    expression: `(() => {
      const panel = document.getElementById('main-log-panel');
      panel.classList.remove('hidden');
      const box = document.getElementById('log-search');
      const r = panel.querySelector('.log-header').getBoundingClientRect();
      const b = box.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
        searchWidth: Math.round(b.width), searchHeight: Math.round(b.height), searchText: box.textContent });
    })()`, returnByValue: true
  });
  const info = JSON.parse(rect.result.value);
  console.log('header:', JSON.stringify(info));
  await sleep(300);

  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: info.x, y: info.y, width: info.w, height: info.h + 60, scale: 2 }
  });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('saved:', OUT);
  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); child.kill(); process.exit(1); });
