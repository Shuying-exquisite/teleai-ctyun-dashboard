'use strict';
// 生成 README 用演示截图：日志用示例数据，账号/实例标识按正则脱敏
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9359;
const OUTDIR = path.join(__dirname, '..', 'docs', 'screenshots');
const token = Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'auth_sessions.json'), 'utf8')))[0];
fs.mkdirSync(OUTDIR, { recursive: true });

const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--hide-scrollbars', '--window-size=1440,1040', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-readme3'), 'about:blank'], { stdio: 'ignore' });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
    let d = ''; res.on('data', c => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 脱敏：账号 ID / 实例 ID / 实例名 / 邮箱
const SCRUB = `(() => {
  const rules = [
    [/ta_[0-9a-f]{8}/g, 'ta_example01'],
    [/01a2[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '01a2c0de-0000-4000-8000-000000000000'],
    [/01a2[0-9a-f]{6}/g, '01a2c0de'],
    [/星辰\\d{2,3}/g, '我的星辰实例'],
    [/\\b\\d{15,20}\\b/g, '212000000000000000'],
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, 'user@example.com']
  ];
  const swap = (t) => { let s = String(t); rules.forEach(([re, rep]) => { s = s.replace(re, rep); }); return s; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  nodes.forEach(n => { const s = swap(n.nodeValue); if (s !== n.nodeValue) n.nodeValue = s; });
  document.querySelectorAll('[title],[placeholder]').forEach(el => {
    ['title', 'placeholder'].forEach(a => { const v = el.getAttribute(a); if (v) el.setAttribute(a, swap(v)); });
  });
  return 'ok';
})()`;

// 多张卡片时给实例名加序号，避免脱敏后重名
const RENUMBER = `(() => {
  document.querySelectorAll('.account-card').forEach((card, i) => {
    const w = document.createTreeWalker(card, NodeFilter.SHOW_TEXT, null);
    const ns = [];
    while (w.nextNode()) ns.push(w.currentNode);
    ns.forEach(n => { if (n.nodeValue.includes('我的星辰实例')) n.nodeValue = n.nodeValue.replace(/我的星辰实例/g, '我的星辰实例 ' + String(i + 1).padStart(2, '0')); });
  });
  return 'ok';
})()`;
// 演示日志（不暴露真实运行记录）
const DEMO_LOGS = `(() => {
  if (typeof eventSource !== 'undefined' && eventSource) { try { eventSource.close(); } catch (e) {} }
  const demo = [
    ['10:24:01', 'System',    '控制台服务已就绪 · 加载 1 个账号 · 监听 8571', 'info', 1],
    ['10:24:02', 'KeepAlive', '星辰云电脑保活守护已启动（周期 300 秒 · 官方 instance/heartbeat）', 'info', 1],
    ['10:28:41', 'KeepAlive', '保活心跳成功（定时）· 1/1 台 · 续期 1 次 · 486ms', 'info', 3],
    ['10:33:41', 'TeleAI',    '已向官方申请云电脑连接链接（实例 01a2c0de）', 'info', 1],
    ['10:33:42', 'KeepAlive', '保活心跳成功（定时）· 1/1 台 · 续期 1 次 · 512ms', 'info', 5],
    ['10:38:40', 'Scheduler', '巡检：实例处于休眠态（status=3），下发 start 唤醒', 'warning', 1],
    ['10:39:12', 'Scheduler', '实例已进入运行态（status=4），保活继续', 'info', 1],
    ['10:43:41', 'KeepAlive', '保活心跳成功（定时）· 1/1 台 · 续期 1 次 · 498ms', 'info', 8],
    ['10:48:41', 'KeepAlive', '保活心跳成功（定时）· 1/1 台 · 续期 1 次 · 503ms', 'info', 10]
  ].map((d, i) => ({ id: 'demo' + i, timestamp: '2026-12-09 ' + d[0], source: d[1], message: d[2], level: d[3], repeatCount: d[4] }));
  try { allReceivedLogs.length = 0; demo.forEach(d => allReceivedLogs.push(d)); } catch (e) { return 'ERR:' + e.message; }
  const badge = document.getElementById('log-status');
  if (badge) { badge.innerText = '已连接'; badge.className = 'badge badge-online'; }
  renderFilteredLogs();
  return 'ok';
})()`;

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
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1040, deviceScaleFactor: 2, mobile: false });

  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(1200);
  await send('Runtime.evaluate', { expression: `localStorage.setItem('ctyun_auth_token', ${JSON.stringify(token)})` });
  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(4500);

  const evalJson = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result.value;
  };
  const saveClip = async (name, expr) => {
    const c = JSON.parse(await evalJson(expr));
    if (!c || c.width < 30) { console.log('SKIP(empty)', name, JSON.stringify(c)); return; }
    const shot = await send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: Math.max(0, c.x), y: Math.max(0, c.y), width: c.width, height: c.height, scale: 2 }
    });
    fs.writeFileSync(path.join(OUTDIR, name), Buffer.from(shot.data, 'base64'));
    console.log('saved', name, JSON.stringify(c));
  };
  const rectOf = (sel) => `(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return JSON.stringify({ x: 0, y: 0, width: 0, height: 0 });
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.x) - 10, y: Math.round(r.y) - 10, width: Math.round(r.width) + 20, height: Math.round(r.height) + 20 });
  })()`;

  console.log('demo logs:', await evalJson(DEMO_LOGS));
  await send('Runtime.evaluate', { expression: `(() => { const p = document.getElementById('main-log-panel'); if (p) p.classList.remove('hidden'); return 1; })()` });
  await sleep(700);
  await evalJson(SCRUB);
  await evalJson(RENUMBER);

  // 1) 日志面板
  await send('Runtime.evaluate', { expression: `document.getElementById('main-log-panel').scrollIntoView({ block: 'center' })` });
  await sleep(600);
  await saveClip('log-panel.png', rectOf('#main-log-panel'));

  // 2) 首页（隐藏未登录遮罩后再截）
  await send('Runtime.evaluate', { expression: `(() => {
    const c = document.getElementById('accounts-container');
    [...c.children].forEach(el => { if (/请登录后查看/.test(el.innerText || '')) el.remove(); });
    window.scrollTo(0, 0);
    return 1;
  })()` });
  await sleep(500);
  await evalJson(SCRUB);
  await send('Page.captureScreenshot', { format: 'png' }).then(shot => {
    fs.writeFileSync(path.join(OUTDIR, 'dashboard.png'), Buffer.from(shot.data, 'base64'));
    console.log('saved dashboard.png');
  });

  // 3) 头像设置（在「修改密码」弹窗内）
  await send('Runtime.evaluate', { expression: `(() => { document.getElementById('change-pwd-modal').classList.remove('hidden'); return 1; })()` });
  await sleep(900);
  await send('Runtime.evaluate', { expression: `(() => { const c = document.querySelector('.avatar-card'); if (c) c.scrollIntoView({ block: 'center' }); return 1; })()` });
  await sleep(600);
  await evalJson(SCRUB);
  await saveClip('avatar-settings.png', rectOf('.avatar-card'));
  await send('Runtime.evaluate', { expression: `document.getElementById('change-pwd-modal').classList.add('hidden')` });
  await sleep(300);

  // 4) 添加云电脑
  await send('Runtime.evaluate', { expression: `openAddAccountModal()` });
  await sleep(1400);
  await evalJson(SCRUB);
  await saveClip('add-account.png', rectOf('#account-modal .modal'));
  await send('Runtime.evaluate', { expression: `document.getElementById('account-modal').classList.add('hidden')` });
  await sleep(300);

  // 5) 用户与配额管理
  await send('Runtime.evaluate', { expression: `openAdminUsersModal()` });
  await sleep(1600);
  await evalJson(SCRUB);
  await saveClip('admin-users.png', rectOf('#admin-users-modal .modal'));

  console.log('jsErrors:', JSON.stringify(errs));
  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); child.kill(); process.exit(1); });


