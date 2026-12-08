'use strict';
// 用最小 DOM 桩把 app.js 载入，然后直接调用星辰卡片渲染函数，检查产出 HTML 的结构完整性。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, '..', 'app', 'static', 'app.js'), 'utf8');

const elemStub = () => ({
  style: {}, classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
  dataset: {}, children: [], value: '', innerHTML: '', innerText: '', textContent: '',
  appendChild() {}, addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
  querySelector() { return null; }, querySelectorAll() { return []; }, focus() {}, remove() {}, cloneNode() { return elemStub(); },
  insertBefore() {}, contains() { return false; }
});

const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  document: {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => elemStub(),
    addEventListener() {},
    body: elemStub(),
    cookie: '',
    documentElement: elemStub()
  },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  navigator: { userAgent: 'node', clipboard: { writeText: async () => {} } },
  location: { href: 'http://127.0.0.1:8571/', reload() {}, origin: 'http://127.0.0.1:8571' },
  EventSource: function () { this.close = () => {}; this.addEventListener = () => {}; },
  WebSocket: function () { this.send = () => {}; this.close = () => {}; },
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  confirm: () => false,
  alert: () => {},
  addEventListener() {},
  removeEventListener() {},
  getComputedStyle: () => ({ gridTemplateColumns: '1fr 1fr 1fr' }),
  window: null,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'app.js' });

const acc = {
  id: 'ta_demo', platform: 'teleai', name: '星辰主号', user: 'u_ta_1',
  features: { keepAlive: true },
  profile: { userName: '星辰用户', mobile: '13800001111' },
  keepaliveInterval: 300,
  webEntry: 'https://agent.teleai.com.cn/teleagent',
  desktops: [{
    desktopId: 'TA-PC-1', desktopName: '星辰节点-北京', useStatus: 25, useStatusText: '运行中',
    flavorName: '星辰AI云电脑', cpu: '4核', memory: '8G', openUrl: 'https://agent.teleai.com.cn/teleagent'
  }],
  liveMetrics: { pulseCount: 12, lastHeartbeatResult: 'success', keepAliveSeconds: 300, cycleCountdown: 210, desktops: [], online: true, status: 'online' }
};

const html = vm.runInContext('buildTeleaiCardHtml', sandbox)(acc);

const checks = [
  ['包含平台徽章', /星辰AI云电脑/.test(html)],
  ['包含账号名', /星辰主号/.test(html)],
  ['包含节点名', /星辰节点-北京/.test(html)],
  ['包含运行中状态', /运行中/.test(html)],
  ['包含保活开关 onchange', /toggleFeature\('ta_demo', 'keepAlive'/.test(html)],
  ['包含立即心跳按钮', /pulseTeleaiNow\('ta_demo'\)/.test(html)],
  ['包含编辑/删除入口', /editAccount\('ta_demo'\)/.test(html) && /deleteAccount\('ta_demo'\)/.test(html)],
  ['倒计时元素带 id', /id="ta-countdown-ta_demo"/.test(html)],
  ['脉冲计数被渲染', /12<\/span> 次/.test(html)],
  ['div 标签配平', (html.match(/<div/g) || []).length === (html.match(/<\/div>/g) || []).length],
  ['无 undefined 泄漏', !/undefined/.test(html)]
];

let bad = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? '  ok    ' : '  FAIL  '}${name}`);
  if (!ok) bad++;
}
console.log(bad === 0 ? '\n卡片渲染检查全部通过\n' : `\n渲染检查失败 ${bad} 项\n`);

// 无会话令牌 / 失效态
const expired = vm.runInContext('buildTeleaiCardHtml', sandbox)({
  ...acc, sessionExpired: true, features: { keepAlive: false }, desktops: [], liveMetrics: { lastHeartbeatResult: 'auth_failed', pulseCount: 3 }
});
const ok2 = /令牌失效/.test(expired) && /重新导入令牌/.test(expired) && /暂未取到云端节点/.test(expired);
console.log(`${ok2 ? '  ok    ' : '  FAIL  '}失效态：如实展示「令牌失效 + 重新导入」且不伪造节点`);
process.exit(bad === 0 && ok2 ? 0 : 1);