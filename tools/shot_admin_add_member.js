'use strict';
// 视觉确认：管理员用户管理弹窗中的「添加成员」表单
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9341;
const OUT = process.argv[2] || path.join(__dirname, 'admin-add-member.png');
const token = Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'auth_sessions.json'), 'utf8')))[0];

const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1280,900', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-adminadd'), 'about:blank'], { stdio: 'ignore' });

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
  const errs = [];
  const send = (m, p) => new Promise(r => { const mid = ++id; pending.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p })); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.text);
  });
  await new Promise(r => ws.on('open', r));
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });

  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(1500);
  await send('Runtime.evaluate', { expression: `localStorage.setItem('ctyun_auth_token', ${JSON.stringify(token)})` });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(3000);

  await send('Runtime.evaluate', { expression: `openAdminUsersModal()` });
  await sleep(1800);

  const info = await send('Runtime.evaluate', {
    expression: `(() => {
      const modal = document.getElementById('admin-users-modal');
      const box = modal.querySelector('.modal-content') || modal.querySelector('.modal-box') || modal.firstElementChild;
      const r = box.getBoundingClientRect();
      const form = modal.querySelector('.admin-add-member');
      const inputs = [...modal.querySelectorAll('.admin-add-member input')].map(i => ({ id: i.id, value: i.value, ph: i.placeholder }));
      return JSON.stringify({
        visible: !modal.classList.contains('hidden'),
        formExists: !!form,
        formRect: form ? { w: Math.round(form.getBoundingClientRect().width), h: Math.round(form.getBoundingClientRect().height) } : null,
        inputs,
        btnText: modal.querySelector('.admin-add-member button')?.textContent.trim(),
        hasFn: typeof submitAdminCreateUser === 'function',
        x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)
      });
    })()`, returnByValue: true
  });
  const d = JSON.parse(info.result.value);
  console.log('modal:', JSON.stringify(d));
  console.log('jsErrors:', JSON.stringify(errs));
  await sleep(300);

  const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: d.x - 6, y: d.y - 6, width: d.w + 12, height: d.h + 12, scale: 2 } });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('saved:', OUT);
  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); child.kill(); process.exit(1); });
