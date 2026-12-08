'use strict';
// 校验日志面板 v2 深色样式是否真正生效（取计算样式，不依赖登录）
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9336;
const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=' + path.join(__dirname, 'edge-profile-style'), 'about:blank'], { stdio: 'ignore' });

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
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(4000);
  const r = await send('Runtime.evaluate', {
    expression: `(() => {
      const panel = document.getElementById('main-log-panel');
      const box = document.getElementById('log-content');
      const cs1 = getComputedStyle(panel), cs2 = getComputedStyle(box);
      return JSON.stringify({
        panelBg: cs1.backgroundImage !== 'none' ? 'gradient' : cs1.backgroundColor,
        panelRadius: cs1.borderRadius,
        boxBg: cs2.backgroundColor,
        boxFont: cs2.fontFamily.split(',')[0],
        boxHeight: cs2.height,
        searchExists: !!document.getElementById('log-search'),
        countText: document.getElementById('log-count').innerText
      });
    })()`, returnByValue: true
  });
  console.log(r.result.value);
  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); child.kill(); process.exit(1); });
