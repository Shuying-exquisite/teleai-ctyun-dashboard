'use strict';
// 端到端：在弹窗里真实填写并点「+ 添加」，确认成员被创建、表格刷新，然后清理
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9343;
const token = Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'auth_sessions.json'), 'utf8')))[0];
const name = 'e2e_' + Math.random().toString(36).slice(2, 6);

const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1280,900', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-e2eadd'), 'about:blank'], { stdio: 'ignore' });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
    let d = ''; res.on('data', c => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const api = async (method, p, body) => {
  const r = await fetch('http://127.0.0.1:8571' + p, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, d: await r.json().catch(() => null) };
};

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
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(1200);
  await send('Runtime.evaluate', { expression: `localStorage.setItem('ctyun_auth_token', ${JSON.stringify(token)})` });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(2800);
  await send('Runtime.evaluate', { expression: `openAdminUsersModal()` });
  await sleep(1500);

  const r1 = await send('Runtime.evaluate', {
    expression: `(() => {
      document.getElementById('admin-new-username').value = ${JSON.stringify(name)};
      document.getElementById('admin-new-password').value = 'abc12345';
      document.getElementById('admin-new-quota').value = '3';
      document.querySelector('.admin-add-member button').click();
      return 'clicked';
    })()`, returnByValue: true, awaitPromise: false
  });
  await sleep(2600);

  const r2 = await send('Runtime.evaluate', {
    expression: `(() => {
      const rows = [...document.querySelectorAll('#admin-users-tbody tr')].map(tr => tr.cells[0]?.innerText.trim());
      const toast = document.querySelector('.toast, .toast-msg, #toast-container')?.innerText || '';
      return JSON.stringify({ rows, toast: toast.replace(/\\s+/g, ' ').slice(0, 120),
        nameAfter: document.getElementById('admin-new-username').value,
        quotaAfter: document.getElementById('admin-new-quota').value });
    })()`, returnByValue: true
  });
  console.log('ui:', JSON.parse(r2.result.value) && r2.result.value);
  console.log('jsErrors:', JSON.stringify(errs));

  const list = await api('GET', '/api/admin/users');
  const created = list.d.find(u => u.username === name);
  console.log('serverSide:', JSON.stringify(created));
  if (created) console.log('cleanup:', JSON.stringify(await api('DELETE', '/api/admin/users/' + created.id)));
  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); child.kill(); process.exit(1); });
