'use strict';
// 登录态下的关键交互回归：注入 token → 打开添加弹窗 → 编辑星辰账号 → 检查异常
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9334;

// 从服务端会话文件取一个可用 token
const sessions = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'auth_sessions.json'), 'utf8'));
const TOKEN = Object.keys(sessions)[0];

const child = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-2'),
  'about:blank'
], { stdio: 'ignore' });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
    let d = '';
    res.on('data', (c) => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

(async () => {
  let tabs = null;
  for (let i = 0; i < 40; i++) {
    try { tabs = await getJson('/json/list'); break; } catch (e) { await new Promise(r => setTimeout(r, 250)); }
  }
  if (!tabs) { console.log('调试端口未就绪'); child.kill(); process.exit(1); }

  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params) => new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const errors = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push('EXCEPTION: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push('CONSOLE.ERROR: ' + msg.params.args.map(a => a.value || a.description || '').join(' '));
    }
  });
  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await send('Page.enable');

  // 先打开页面一次以设置 localStorage（同源）
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await new Promise(r => setTimeout(r, 1500));
  await send('Runtime.evaluate', { expression: `localStorage.setItem('ctyun_auth_token', ${JSON.stringify(TOKEN)});` });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await new Promise(r => setTimeout(r, 6000));

  const dump = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      cards: document.querySelectorAll('#accounts-container .account-card, #accounts-container [class*=card]').length,
      cardText: (document.querySelector('#accounts-container')?.innerText || '').replace(/\\s+/g,' ').slice(0,220),
      viewTabsShown: (() => { const g = document.getElementById('account-view-tabs-group'); return g ? getComputedStyle(g).display : 'none'; })(),
      logBtns: [...document.querySelectorAll('#log-event-group button')].map(b => b.innerText.trim()),
      logActions: [...document.querySelectorAll('.log-action-group button')].map(b => b.innerText.trim()),
      logCount: document.getElementById('log-count')?.innerText || '',
      logSearch: !!document.getElementById('log-search'),
      logLineCount: document.querySelectorAll('#log-content .log-line').length,
      logEmpty: document.querySelector('#log-content .log-empty')?.innerText || '',
      statCards: [...document.querySelectorAll('#main-stats-grid .stat-card')].map(c => c.innerText.replace(/\\s+/g,' ').trim()),
      userMenu: [...document.querySelectorAll('#user-dropdown-menu .dropdown-item')].map(b => b.innerText.trim()),
      hasNotifyModal: !!document.getElementById('user-notify-modal')
    })`,
    returnByValue: true
  });
  console.log('登录后页面:', dump.result.value);

  // 1) 打开「添加云电脑」弹窗
  const r1 = await send('Runtime.evaluate', {
    expression: `(() => { try { openAddAccountModal();
      const p = document.getElementById('panel-add-teleai');
      return JSON.stringify({ ok: true, modalOpen: !document.getElementById('account-modal').classList.contains('hidden'), teleaiVisible: p ? !p.classList.contains('hidden') : false, title: document.getElementById('modal-account-title').innerText });
    } catch (e) { return JSON.stringify({ ok: false, err: e.message }); } })()`,
    returnByValue: true
  });
  console.log('添加弹窗:', r1.result.value);

  // 2) 关闭后编辑第一个账号
  const r2 = await send('Runtime.evaluate', {
    expression: `(() => { try { closeModal('account-modal');
      const acc = (typeof accounts !== 'undefined' && accounts[0]) ? accounts[0] : null;
      if (!acc) return JSON.stringify({ ok:false, err:'没有账号数据' });
      editAccount(acc.id);
      return JSON.stringify({ ok: true, title: document.getElementById('modal-account-title').innerText, name: document.getElementById('teleai-name')?.value, interval: document.getElementById('teleai-interval')?.value });
    } catch (e) { return JSON.stringify({ ok: false, err: e.message }); } })()`,
    returnByValue: true
  });
  console.log('编辑弹窗:', r2.result.value);

  // 3) 打开全局设置（只读，不保存配置）
  const r3 = await send('Runtime.evaluate', {
    expression: `(() => { try { closeModal('account-modal'); openSettingsModal();
      return JSON.stringify({ ok: true, title: document.querySelector('#settings-modal h3')?.innerText,
        hasCron: !!document.getElementById('cron-task-time'),
        titleInput: document.getElementById('set-system-title')?.value });
    } catch (e) { return JSON.stringify({ ok: false, err: e.message }); } })()`,
    returnByValue: true
  });
  console.log('设置弹窗:', r3.result.value);

  console.log('JS 错误数:', errors.length);
  errors.slice(0, 8).forEach(e => console.log(' -', e));
  ws.close(); child.kill(); process.exit(0);
})();



