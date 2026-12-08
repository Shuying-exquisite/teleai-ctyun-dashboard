'use strict';
// 无需登录的日志面板自检：注入伪造日志到前端内存，验证分类过滤/搜索/折叠徽章/空态/暂停按钮。
// 只操作浏览器内存，不写任何后端数据。
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9335;

const child = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + path.join(__dirname, 'edge-profile-logui'),
  'about:blank'
], { stdio: 'ignore' });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
    let d = '';
    res.on('data', (c) => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  let tabs = null;
  for (let i = 0; i < 40; i++) {
    try { tabs = await getJson('/json/list'); break; } catch (e) { await sleep(250); }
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

  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return { __err: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
    return r.result.value;
  };

  await send('Page.navigate', { url: 'http://127.0.0.1:8571/' });
  await sleep(4500);

  // 注入 4 条伪造日志：心跳（x7）、错误、系统、业务
  const seeded = await evalJs(`(() => {
    const mocks = [
      { id:'log_t1', timestamp:'2026-12-09 10:00:00', source:'KeepAlive', message:'✅ 保活心跳成功（定时）· 1/1 台 · 续期 1 次 · 702ms', level:'info', accountName:'星辰155', platform:'teleai', repeatCount:7 },
      { id:'log_t2', timestamp:'2026-12-09 10:01:00', source:'TeleAI', message:'令牌校验失败: HTTP 401', level:'error', accountName:'星辰155', platform:'teleai', repeatCount:1 },
      { id:'log_t3', timestamp:'2026-12-09 10:02:00', source:'System', message:'控制台服务已就绪 · 加载 1 个账号 · 监听 8571', level:'success', accountName:'', platform:'teleai', repeatCount:3 },
      { id:'log_t4', timestamp:'2026-12-09 10:03:00', source:'TeleAI', message:'已向官方申请云电脑连接链接', level:'info', accountName:'星辰155', platform:'teleai', repeatCount:1 }
    ];
    allReceivedLogs = mocks.slice();
    renderedLogLines.clear();
    switchLogFilter('all');
    return { lines: document.querySelectorAll('#log-content .log-line').length, count: document.getElementById('log-count').innerText };
  })()`);
  console.log('全部分类:', JSON.stringify(seeded));

  const rendered = await evalJs(`(() => {
    const first = document.querySelector('#log-content .log-line');
    return { html: first ? first.innerHTML.slice(0,260) : '', timeText: first?.querySelector('.log-time')?.innerText || '', srcChip: first?.querySelector('.log-source')?.innerText || '', badge: first?.querySelector('.badge-repeat')?.innerText || '' };
  })()`);
  console.log('单行渲染:', JSON.stringify(rendered));

  const filters = await evalJs(`(async () => {
    const out = {};
    for (const f of ['heartbeat','error','system','all']) {
      switchLogFilter(f);
      out[f] = { lines: document.querySelectorAll('#log-content .log-line').length, count: document.getElementById('log-count').innerText, active: document.querySelector('.log-filter-group .btn-primary')?.innerText.trim() };
    }
    return out;
  })()`);
  console.log('分类过滤:', JSON.stringify(filters));

  const search = await evalJs(`(async () => {
    switchLogFilter('all');
    onLogSearchInput('401');
    await new Promise(r => setTimeout(r, 300));
    const hit = { lines: document.querySelectorAll('#log-content .log-line').length, count: document.getElementById('log-count').innerText };
    onLogSearchInput('不存在的关键字zzz');
    await new Promise(r => setTimeout(r, 300));
    const miss = { lines: document.querySelectorAll('#log-content .log-line').length, empty: document.querySelector('#log-content .log-empty')?.innerText || '' };
    onLogSearchInput('');
    await new Promise(r => setTimeout(r, 300));
    return { hit, miss, restored: document.querySelectorAll('#log-content .log-line').length };
  })()`);
  console.log('关键字搜索:', JSON.stringify(search));

  const pause = await evalJs(`(() => {
    const btn = document.getElementById('btn-autoscroll');
    const before = btn.innerText; toggleLogPause();
    const after = btn.innerText; toggleLogPause();
    return { before, after, back: btn.innerText };
  })()`);
  console.log('暂停滚动:', JSON.stringify(pause));

  const empty = await evalJs(`(() => {
    allReceivedLogs = []; renderedLogLines.clear(); renderFilteredLogs();
    return { html: document.getElementById('log-content').innerText.trim(), count: document.getElementById('log-count').innerText };
  })()`);
  console.log('空态:', JSON.stringify(empty));

  const actions = await evalJs(`[...document.querySelectorAll('.log-action-group button')].map(b => b.innerText.trim())`);
  const searchDefault = await evalJs(`JSON.stringify({
    text: document.getElementById('log-search').textContent,
    editable: document.getElementById('log-search').isContentEditable,
    placeholder: getComputedStyle(document.getElementById('log-search'), '::before').content,
    tag: document.getElementById('log-search').tagName
  })`);
  console.log('搜索框初始:', searchDefault);

  // 输入 → 过滤 → 清空复位（contenteditable 版）
  const searchBox = await evalJs(`(async () => {
    // 前面的空态测试清空了数组，这里重新注入两条用于验证过滤链路
    allReceivedLogs = [
      { id:'log_s1', timestamp:'2026-12-09 11:00:00', source:'TeleAI', message:'令牌校验失败: HTTP 401', level:'error', accountName:'星辰155', platform:'teleai', repeatCount:1 },
      { id:'log_s2', timestamp:'2026-12-09 11:01:00', source:'KeepAlive', message:'✅ 保活心跳成功（定时）', level:'info', accountName:'星辰155', platform:'teleai', repeatCount:2 }
    ];
    renderedLogLines.clear();
    switchLogFilter('all');
    const box = document.getElementById('log-search');
    box.textContent = '401';
    onLogSearchInput(box.textContent);
    await new Promise(r => setTimeout(r, 300));
    const typed = { lines: document.querySelectorAll('#log-content .log-line').length, count: document.getElementById('log-count').innerText };
    box.textContent = '';
    onLogSearchInput('');
    await new Promise(r => setTimeout(r, 300));
    return JSON.stringify({ typed, cleared: { lines: document.querySelectorAll('#log-content .log-line').length } });
  })()`);
  console.log('搜索框输入/清空:', searchBox);
  const filterLabels = await evalJs(`[...document.querySelectorAll('#log-event-group button')].map(b => b.innerText.trim())`);
  const title = await evalJs(`document.querySelector('.log-title')?.innerText || ''`);
  console.log('工具条:', JSON.stringify({ title, tabs: filterLabels, actions }));
  console.log('JS 错误数:', errors.length, errors.slice(0, 5));

  ws.close();
  child.kill();
  process.exit(0);
})().catch(e => { console.error('脚本异常:', e.message); child.kill(); process.exit(1); });
