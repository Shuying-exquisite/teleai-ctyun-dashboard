'use strict';
// 验证：从「用户管理」弹窗点「修改密码」，子弹窗出现在最上层且居中可见
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9345;
const OUT = process.argv[2] || path.join(__dirname, 'admin-pwd-layer.png');
const token = Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'auth_sessions.json'), 'utf8')))[0];

const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1280,860', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-pwdlayer'), 'about:blank'], { stdio: 'ignore' });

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
  let id = 0; const pending = new Map(); const errs = [];
  const send = (m, p) => new Promise(r => { const mid = ++id; pending.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p })); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.text);
  });
  await new Promise(r => ws.on('open', r));
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(1200);
  await send('Runtime.evaluate', { expression: `localStorage.setItem('ctyun_auth_token', ${JSON.stringify(token)})` });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(2800);

  await send('Runtime.evaluate', { expression: `openAdminUsersModal()` });
  await sleep(1600);
  await send('Runtime.evaluate', { expression: `document.querySelector('#admin-users-tbody tr button[onclick*="openAdminSetPwdModal"]').click()` });
  await sleep(900);

  const r = await send('Runtime.evaluate', {
    expression: `(() => {
      const pwd = document.getElementById('admin-user-pwd-modal');
      const users = document.getElementById('admin-users-modal');
      const box = pwd.querySelector('.modal').getBoundingClientRect();
      const cx = Math.round(box.x + box.width / 2), cy = Math.round(box.y + box.height / 2);
      const topEl = document.elementFromPoint(cx, cy);
      return JSON.stringify({
        pwdVisible: !pwd.classList.contains('hidden'),
        pwdZ: getComputedStyle(pwd).zIndex,
        usersZ: getComputedStyle(users).zIndex,
        pwdAbove: parseInt(getComputedStyle(pwd).zIndex, 10) > parseInt(getComputedStyle(users).zIndex, 10),
        insideViewport: box.y >= 0 && box.bottom <= window.innerHeight && box.x >= 0 && box.right <= window.innerWidth,
        centerHit: topEl ? (pwd.contains(topEl) ? 'pwd-modal' : (users.contains(topEl) ? 'users-modal' : topEl.className)) : 'none',
        targetUser: document.getElementById('admin-edit-username').value,
        rect: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) }
      });
    })()`, returnByValue: true
  });
  const d = JSON.parse(r.result.value);
  console.log('check:', JSON.stringify(d));
  console.log('jsErrors:', JSON.stringify(errs));
  await sleep(300);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('saved:', OUT);

  // 关闭子弹窗后，父弹窗应恢复到可交互
  await send('Runtime.evaluate', { expression: `closeModal('admin-user-pwd-modal')` });
  await sleep(400);
  const back = await send('Runtime.evaluate', {
    expression: `(() => {
      const users = document.getElementById('admin-users-modal');
      const b = users.querySelector('.modal').getBoundingClientRect();
      const el = document.elementFromPoint(Math.round(b.x + b.width / 2), Math.round(b.y + 40));
      return JSON.stringify({ usersVisible: !users.classList.contains('hidden'), usersZAfter: users.style.zIndex || 'inline-none', hitIsUsers: users.contains(el) });
    })()`, returnByValue: true
  });
  console.log('afterClose:', back.result.value);

  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); child.kill(); process.exit(1); });
