const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const dns = require('dns');

// 全局优先使用 IPv4，彻底根治 Docker 容器及宿主机双栈网络下因 IPv6 无外网网关导致的 10 秒超时假死
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

const WebSocket = require('ws');
const { AuthManager } = require('./app/auth_manager');
const { TaskScheduler } = require('./app/tasks/scheduler');
const { TeleaiClient, TeleaiAuthError, LOG_SOURCE: TELEAI_LOG_SOURCE, WEB_ENTRY: TELEAI_WEB_ENTRY, diagnoseTokenShape } = require('./app/teleai/teleai_client');
const { LogPersister } = require('./app/persist_log');

// 全局异常拦截看门狗 (确保守护服务长期稳定运行不宕机)
// 【2026-09-27 退出取证】现场：面板曾静默死亡一次（exit=1、stdout/stderr 零输出、
// 无 WER 记录、stderr 捕获已证实有效）⇒ 排除 JS 未捕获异常（handler 会吞且不退出）
// 与原生崩溃（会打印 FATAL）⇒ 系外部终止（当时 Defender 正在做安全智能更新）。
// 教训：进程自己死了却不留任何痕迹，违反本项目"退出绝不静默"原则。故补三件事：
//   ① 异常/拒绝除 console.error 外**同时落持久日志**（stderr 可能丢失，jsonl 一定在）；
//   ② 'exit' 钩子记录退出码（进程自杀/正常退出均可见）；
//   ③ SIGINT/SIGTERM 记录并优雅退出（被要求停止时也留证）。
process.on('uncaughtException', (err) => {
  console.error('[!] 系统未捕获异常已拦截 (常驻保障):', err?.message || err);
  try { appendLog('System', `⚠️ 未捕获异常已拦截（进程继续运行）: ${(err && err.message) || err}`, 'error'); } catch (e) { /* 日志不可用则仅 console */ }
});
process.on('unhandledRejection', (reason) => {
  console.error('[!] 系统未处理 Promise 拒绝已拦截:', reason?.message || reason);
  try { appendLog('System', `⚠️ 未处理 Promise 拒绝已拦截: ${(reason && reason.message) || reason}`, 'error'); } catch (e) { /* 同上 */ }
});
process.on('exit', (code) => {
  try {
    appendLog('System', `⚠️ 主进程即将退出 (code=${code})${code === 0 ? '' : ' —— 非零退出码，请对照上一条异常/信号日志'}`, code === 0 ? 'warning' : 'error');
  } catch (e) { /* 退出路径尽力而为 */ }
});
process.on('SIGINT', () => {
  try { appendLog('System', '收到 SIGINT (Ctrl+C)，主进程即将退出', 'warning'); } catch (e) { /* 同上 */ }
  process.exit(0);
});
process.on('SIGTERM', () => {
  try { appendLog('System', '收到 SIGTERM，主进程即将退出', 'warning'); } catch (e) { /* 同上 */ }
  process.exit(0);
});

const PORT = process.env.PORT || 8571;
const DATA_DIR = process.env.CTYUN_DATA_DIR || path.join(__dirname, 'data');
const STATIC_DIR = path.join(__dirname, 'app', 'static');
const CONFIG_FILE = path.join(DATA_DIR, 'app_config.json');
const ACCOUNTS_JSON = path.join(DATA_DIR, 'accounts.json');
const DEVICES_DIR = path.join(DATA_DIR, 'devices');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(DEVICES_DIR)) fs.mkdirSync(DEVICES_DIR, { recursive: true });

// 运行日志落盘（按北京日期滚动，默认保留 7 天）。
// 为什么：日志原本只在内存 `logs` 数组里，服务重启即丢 —— 事后无法复盘
// "机器为何被关机、当时保活在不在跑"。落盘失败会自动降级为仅内存，绝不影响主流程。
const LOG_DIR = path.join(DATA_DIR, 'logs');
const BOOT_LOG_LINES = Math.max(0, parseInt(process.env.CTYUN_LOG_BOOT_LINES, 10) || 400);
const logPersister = new LogPersister({
  dir: LOG_DIR,
  retentionDays: parseInt(process.env.CTYUN_LOG_RETENTION_DAYS, 10) || 7,
  onError: (msg) => console.error(`[日志落盘] ${msg}`)
});
logPersister.init();

console.log('[*] 纯原生超轻量内核已启动 (纯 HTTP/WebSocket 协议直连，纯净无负担)');

const logs = [];
const sseClients = new Set();

function getBeijingTimeString() {
  const d = new Date();
  return d.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

function getBeijingTimeOnly() {
  const d = new Date();
  return d.toLocaleTimeString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

function getBeijingDateOnly() {
  const d = new Date();
  return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

let logIdCounter = 0;

function isHeartbeatOrRoutine(source, message) {
  if (source === 'Heartbeat') return true;
  if (!message) return false;
  // 【2026-09-23】数据面保活的 progress 日志（progress hb_sent=... hb_recv=...）每 10s 一条、
  // 数字持续变化，需并入 routine 合并（只保留最新一条 + xN 计数）
  if (message.includes('progress hb_sent=')) return true;
  return message.includes('心跳') || message.includes('保活周期') || message.includes('保持长连接') || message.includes('长连接保活') || message.includes('发送保活') || message.includes('REDQ') || message.includes('103 认证') || message.includes('118 用户身份') || message.includes('118 身份');
}

/**
 * 折叠键归一化：把消息里的数字一律替换为 N。
 *
 * 【为什么需要 · 用户 2026-09-25】「progress hb_sent= 后面的不管咋变化，都属于同一种类型，
 * 不用重复日志，显示最新的，然后后面 x 几就行」。同一件事只有数字在变的日志还有很多
 * （移动公众的「累计 N 次」「累计 N 台成功」「在线时长 N小时N分N秒」），
 * 若按原文逐字比对，每一轮都会被判成"新消息"→ 每轮新增一行。
 */
function normalizeRoutineDigits(message) {
  return String(message).replace(/\d+/g, 'N');
}

/**
 * 例行日志分类：只有命中这些"周期性口头禅"的消息才允许跨条目折叠。
 * 不命中 → 返回 null，绝不参与折叠（保证异常/业务事件永不被合并掉）。
 */
const ROUTINE_MESSAGE_PATTERNS = [
  'progress hb_sent=',   // ZTE 数据面 / 控制面心跳指标（约每 10s 一条，数字必变）
  'progress slow=',      // SCG（深信服）数据面 hold 进度（约每 10s 一条，数字必变；display 状态变化会自然另起一条）
  'SCG 材料探测',         // SCG firm-auth 材料巡检（presence 布尔，材料状态变化时内容才会变）
  '账号态探针通过',        // 移动公众 L1 账号态探针
  '桌面登记成功',          // 移动公众 L2 桌面登记
  '分层巡检结果',          // 移动公众 L1/L2 汇总汇报
  '已同步桌面列表',        // 移动公众桌面同步
  '心跳', '保活周期', '保持长连接', '长连接保活', '发送保活',
  'REDQ', '103 认证', '118 用户身份', '118 身份',
  // 【2026-12-09 用户要求·日志降噪】启动链路的固定播报：
  // 这些消息每次重启都会各来一条，内容只差账号数/周期等数字，属于"开机口头禅"，
  // 归入例行日志后同一条只留最新 + xN，重启十次也只占一行。
  '控制台服务已就绪',
  '巡检调度已启动',
  '保活守护已启动',
];

/**
 * 计算"例行日志折叠键"：同 source + 同类型（去数字后文本一致）才得同一个键。
 * 键里**必带 source**，确保三平台日志各自成流、绝不互相折叠。
 */
function routineFoldKey(source, message) {
  if (!message) return null;
  const m = String(message);
  if (source === 'Heartbeat') return 'Heartbeat|' + normalizeRoutineDigits(m);
  for (const pattern of ROUTINE_MESSAGE_PATTERNS) {
    if (m.includes(pattern)) return source + '|' + normalizeRoutineDigits(m);
  }
  return null;
}

/**
 * 例行日志折叠索引：折叠键 → 内存里那一条日志对象。
 *
 * 【为什么不再用"向前扫 N 条" · 用户 2026-09-25 第六轮】
 * 原实现从数组末尾向前最多扫 300 条找同类条目。但一轮巡检里，多个账号的 progress / 心跳
 * 会插入成百上千条日志，一旦超过窗口，同类条目就**找不到上一轮那条** → 另起一条新的、
 * 从 x1 重新累计。真机回放里「分层巡检结果」被劈成 x190 + x37 两条，正是这个原因。
 * 改为按折叠键直接查表 ⇒ O(1) 命中上一轮那条，窗口大小不再影响正确性。
 */
const routineFoldIndex = new Map();

/** 折叠索引键：折叠键 + level + 账号（折叠键本身已含 source） */
function routineFoldIndexKey(foldKey, level, accountName) {
  return foldKey + '\u0000' + (level || 'info') + '\u0000' + (accountName || '');
}

// ---------------------------------------------------------------------------
// 【2026-09-26 用户要求】例行日志折叠计数（xN）按天清零
// ---------------------------------------------------------------------------
// 用户原话：「[ZTE样本主号] progress hb_sent=261 hb_recv=555 data=5 left=637sx4056
//            类似这样的日志，要按天清零，不然一直循环下去增加数量了。0点更新一下吧。」
//
// 折叠徽章 xN = "这条例行日志累计重复了多少次"，它此前只增不减（x4056 → x4057 …）。
// 现改为**按北京时间每天 0 点归 1**，当天内照旧累计 ⇒ 界面上的 xN 表示"今日重复次数"。
//   ① 只动**例行日志**（routineFoldKey 非空）——异常/业务条目一条都不许碰（取证红线）；
//   ② 只把 repeatCount 归 1，**不改文本、不删条目、不动磁盘原始流水**（落盘那 4000+ 条仍在）；
//   ③ 双保险：appendLog 惰性检查（进程休眠/重启后自动补上）+ 北京 0 点定时器（界面即时刷新）。
let routineFoldDay = getBeijingDateOnly();

/**
 * 跨天则把例行日志的折叠计数归 1。返回被重置的条目数（0 = 未跨天或无命中）。
 * @param {boolean} notify 是否经 SSE 立刻把归零后的条目推给前端（定时器路径用 true）。
 *   惰性路径传 false：紧接其后的那条新日志本来就会触发一次 SSE 更新，无需重复推送。
 */
function rolloverRoutineFoldCountsIfNeeded(notify) {
  const today = getBeijingDateOnly();
  if (today === routineFoldDay) return 0;
  routineFoldDay = today;
  let changed = 0;
  for (const entry of logs) {
    if (!entry || typeof entry.message !== 'string') continue;
    // ⚠️ 非例行日志（异常 / 业务事件）绝不触碰 —— 与折叠机制同一条红线
    if (!routineFoldKey(entry.source, entry.message)) continue;
    if ((entry.repeatCount || 1) <= 1) continue;
    entry.repeatCount = 1;
    changed++;
    if (!notify) continue;
    const payload = { ...entry, isUpdate: true };
    for (const client of sseClients) {
      try {
        if (canUserSeeLog(client.session, entry)) {
          client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      } catch (e) {
        sseClients.delete(client);
      }
    }
  }
  return changed;
}

/** 距下一个北京 0 点还有多少毫秒（北京无夏令时，恒 UTC+8，故可纯算术） */
function msUntilNextBeijingMidnight() {
  const OFFSET_MS = 8 * 3600 * 1000;
  const bj = Date.now() + OFFSET_MS;
  return (Math.floor(bj / 86400000) + 1) * 86400000 - bj;
}

/** 北京 0 点触发清零；**自续期**重排下一个 0 点（不做 while 轮询） */
function scheduleRoutineFoldDayRollover() {
  const timer = setTimeout(() => {
    try {
      rolloverRoutineFoldCountsIfNeeded(true);
    } catch (e) {
      // 日志维护出错绝不影响主流程，但必须留痕（不得空 catch）
      console.error(`[日志折叠] 跨天清零失败: ${e.message}`);
    }
    scheduleRoutineFoldDayRollover();
  }, msUntilNextBeijingMidnight());
  if (timer.unref) timer.unref();
}
scheduleRoutineFoldDayRollover();

// 自动日志清理维护定时器：每小时执行一次，自动清理超过 3 天的历史日志或多于 2000 条的数据
setInterval(() => {
  if (logs.length > 1500) {
    logs.splice(0, logs.length - 1000);
  }
}, 3600 * 1000);

/** 智能推断平台归属（本面板只保留星辰AI云电脑一个平台） */
function inferLogPlatform(source, platform) {
  // 星辰AI云电脑（TeleAI / TeleAgent）日志源独立成流
  // 用字面量比较，避免被测试沙箱抽取本函数时因缺少模块常量而 ReferenceError
  if (source === 'TeleAI' || source === 'TeleAgent') return 'teleai';
  return 'teleai';
}

/** 构造一条原始日志条目（不做任何折叠） */
function buildLogEntry(source, message, level = 'info', accountName = '', platform = 'teleai') {
  return {
    id: 'log_' + (++logIdCounter),
    timestamp: getBeijingTimeString(),
    source,
    message,
    level,
    accountName: accountName || '',
    platform: inferLogPlatform(source, platform),
    repeatCount: 1
  };
}

/**
 * 把一条日志并入内存日志流（重复项折叠为 xN + SSE 推送）。
 *
 * 【落盘与折叠的分工】磁盘上保留的是**原始流水**（每条 progress 心跳都在），
 * 本函数只负责内存/UI 侧的展示折叠 —— 取证信息不得因折叠而丢失。
 */
function ingestLogEntry(entry) {
  if (!entry || typeof entry.message !== 'string') return;
  const source = entry.source;
  const message = entry.message;
  const level = entry.level || 'info';
  const accountName = entry.accountName || '';
  const nowTime = entry.timestamp || getBeijingTimeString();

  // 全双工智能折叠机制：
  // 1. 同来源同内容的完全一致重复消息合并
  // 2. 心跳/周期性 routine 消息合并（只保留最新一条并叠加次数计数）

  // 【2026-09-25 用户要求·第四轮】例行日志按"折叠键"跨条目收敛。
  //
  // 旧实现只认 progress，且**遇到同 source 的非同类日志就中断向前搜索**（该逻辑已删除）。
  // 真机回放暴露了后果：一次保活里 progress 被"隧道建立 / 切片结束 / 心跳成功"等正常日志
  // 打断多次 → 每断一次就新起一条，各自累计 xN；内存里同源同账号的 progress 条目一度
  // 多达 21 条（x89 / x49 / x41 …），用户看到的正是"x11、x12、x13 … 一长串"。
  //
  // 现在改为：只要属于同类例行日志（routineFoldKey 相同），无论中间夹了什么、无论数字怎么变，
  // 一律并入**同一条** —— 只保留最新文本 + xN。异常与业务事件因 routineFoldKey 为 null
  // 而完全不参与折叠，取证信息一条不少。
  const foldKey = routineFoldKey(source, message);
  const foldIndexKey = foldKey ? routineFoldIndexKey(foldKey, level, accountName) : null;
  if (foldIndexKey) {
    const prev = routineFoldIndex.get(foldIndexKey);
    // 索引里可能是**已被淘汰出内存数组**的陈旧条目（数组有 2000 条上限），命中后先验明真身
    const at = prev ? logs.indexOf(prev) : -1;
    if (at !== -1) {
      prev.timestamp = nowTime;
      prev.message = message;
      prev.platform = entry.platform;
      prev.repeatCount = (prev.repeatCount || 1) + 1;
      // 【2026-09-24 用户要求·第三轮】折叠把该条目的时间戳推进到了"现在"，
      // 若仍留在原索引，历史回放会呈现"时间倒挂"（最新时间戳却排在中间）。
      // 因此把它移动到数组末尾 —— 保证 logs 恒为时间升序、最新一条永远在最后。
      if (at !== logs.length - 1) {
        logs.splice(at, 1);
        logs.push(prev);
      }
      const updatePayload = { ...prev, isUpdate: true };
      for (const client of sseClients) {
        try {
          if (canUserSeeLog(client.session, prev)) {
            client.res.write(`data: ${JSON.stringify(updatePayload)}\n\n`);
          }
        } catch (e) {
          sseClients.delete(client);
        }
      }
      return;
    }
    // 陈旧条目（已不在数组里）：清掉索引，等价于"本轮另起一条"
    if (prev) routineFoldIndex.delete(foldIndexKey);
  }

  // 【2026-09-25 第五轮】旧逻辑在这里还有一条「只看最后一条 + 只要两条都是例行就合并」
  // （isRoutinePair）的旁路。它有两个后果：
  //   ① 不同**类**的例行日志（progress hb_sent=… 与「心跳保持成功」）只要相邻就会互相折进去，
  //      把各自的 xN 搅在一起 —— 这正是「5 次心跳只累计出 x4」的根因；
  //   ② 它只看最后一条，跨条目场景必须靠上面的 routineFoldIndex 查表。
  // 现在例行日志的折叠**只认 routineFoldKey（键相同才合并）**；这里仅保留"完全同文本相邻重复"，
  // 用于非例行的连发重复（例如同一条错误连报两次），其判定不涉及任何"同源即兄弟"的宽松假设。
  if (logs.length > 0) {
    const last = logs[logs.length - 1];
    const sameAcc = (last.accountName || '') === (accountName || '');
    const sameSrc = last.source === source;
    const sameLvl = last.level === level;

    const isRepeat = sameAcc && sameSrc && sameLvl && last.message === message;

    if (isRepeat) {
      last.timestamp = nowTime;
      last.message = message;
      last.platform = entry.platform;
      last.repeatCount = (last.repeatCount || 1) + 1;
      // 这条"完全同文本"的重复若也属例行日志，顺手登记进折叠索引，
      // 免得下一轮心跳因为"索引里查不到"而另起一条。
      if (foldIndexKey) routineFoldIndex.set(foldIndexKey, last);

      const updatePayload = { ...last, isUpdate: true };
      for (const client of sseClients) {
        try {
          if (canUserSeeLog(client.session, last)) {
            client.res.write(`data: ${JSON.stringify(updatePayload)}\n\n`);
          }
        } catch (e) {
          sseClients.delete(client);
        }
      }
      return;
    }
  }

  // 关键事件、任务达成、异常告警或新业务：单独生成高亮条目
  logs.push(entry);
  // 例行日志登记进折叠索引：下一轮同类消息将直接命中它，不再依赖"向前扫 N 条"
  if (foldIndexKey) routineFoldIndex.set(foldIndexKey, entry);
  if (logs.length > 2000) logs.shift();

  // 推送给具备权限的 SSE 客户端
  for (const client of sseClients) {
    try {
      if (canUserSeeLog(client.session, entry)) {
        client.res.write(`data: ${JSON.stringify(entry)}\n\n`);
      }
    } catch (e) {
      sseClients.delete(client);
    }
  }
}

/**
 * 记录一条日志。
 *
 * 【顺序很重要】先落盘、后折叠：
 *   磁盘上留的是**原始流水**（例如数据面 progress 每 10s 一条全部保留），
 *   内存里则折叠成一条 + xN 供界面展示。这样既能"事后取证"，界面又不会被刷屏。
 *   历史教训：日志只在内存里时，服务一重启就无法复盘"关机那一刻保活在不在跑"。
 */
function appendLog(source, message, level = 'info', accountName = '', platform = 'teleai') {
  // 【2026-09-26】跨天则**先把例行日志的折叠计数归零**，再落这条新日志 ——
  // 保证"昨天那条"的 xN 不会在跨天后的第一条上被加成 x(N+1)（进程休眠/重启后靠这里补上）。
  rolloverRoutineFoldCountsIfNeeded(false);
  const entry = buildLogEntry(source, message, level, accountName, platform);
  logPersister.append(entry);
  ingestLogEntry(entry);
}

/**
 * 【2026-12-09】已废弃模块的历史文案：磁盘里还留着四平台时代的调度/任务播报，
 * 单平台面板再回灌它们只会让人误以为"现在还有这些任务"，因此回灌时直接丢弃。
 * 只影响**展示**，磁盘原始流水一条不删（取证仍在）。
 */
const LEGACY_BOOT_NOISE = [
  '自动化调度引擎已启动',
  '下一次自动化任务将在',
  '所有任务分项均由独立 Cron',
  '开始按序执行',
  '原生任务流程',
  '今日云电脑全部自动化任务',
  '移动公众',
  '移动爱家',
  '天翼云',
  'ydpc',
  'ecloud',
  'EcloudDefaultFeatures',
  'buildEcloudDefaultFeatures',
  'refreshOfficialTasks',
];

function isLegacyBootNoise(message) {
  const m = String(message || '');
  return LEGACY_BOOT_NOISE.some(k => m.includes(k));
}

/**
 * 启动时从磁盘回灌最近的日志到内存，使服务重启后控制台不至于空白。
 * 回灌只走 ingestLogEntry（折叠 + 入内存），**不再回写磁盘**，避免自我复制。
 */
function bootstrapLogsFromDisk() {
  if (BOOT_LOG_LINES <= 0) return 0;
  let rows = [];
  try {
    rows = logPersister.loadRecent(BOOT_LOG_LINES);
  } catch (e) {
    console.error(`[日志落盘] 启动回灌失败: ${e.message}`);
    return 0;
  }
  let restored = 0;
  let skippedRoutine = 0;
  for (const row of rows) {
    const source = row.source || 'System';
    const message = row.message || '';
    // 【2026-12-09 用户要求·日志降噪】例行日志（心跳 / 进度 / 开机播报）一律不回灌。
    // 原因：磁盘里是原始流水，几百条心跳灌进内存后会立刻被折叠成一两条并累成 x197 之类的数字，
    // 既看不懂又顶掉真正的异常记录；界面需要的是"发生过什么"，不是"心跳了多少次"。
    if (routineFoldKey(source, message)) { skippedRoutine += 1; continue; }
    if (isLegacyBootNoise(message)) { skippedRoutine += 1; continue; }
    ingestLogEntry({
      id: 'log_' + (++logIdCounter),
      timestamp: row.timestamp || getBeijingTimeString(),
      source,
      message,
      level: row.level || 'info',
      accountName: row.accountName || '',
      platform: row.platform || 'teleai',
      repeatCount: Math.max(1, parseInt(row.repeatCount, 10) || 1)
    });
    restored += 1;
  }
  // 回灌结果只入内存（不再落盘），且刻意避开折叠关键字，避免每次重启都叠加计数
  if (restored > 0 || skippedRoutine > 0) {
    ingestLogEntry({
      id: 'log_' + (++logIdCounter),
      timestamp: getBeijingTimeString(),
      source: 'System',
      message: `已恢复 ${restored} 条历史记录${skippedRoutine ? `（另有 ${skippedRoutine} 条例行轮询记录已折叠，不重复展示）` : ''}`,
      level: 'info',
      accountName: '',
      platform: 'teleai',
      repeatCount: 1
    });
  }
  return restored;
}

function canUserSeeLog(session, logEntry) {
  // 未登录完全不可见日志
  if (!session) return false;
  // 管理员可见全局所有日志
  if (session.role === 'admin') return true;
  
  // 普通用户权限严格收敛：只能看到属于自己用户账号的相关日志
  const currentUsername = session.username;

  // 1. 如果是认证或用户操作日志，只有针对该用户自己的日志才展示给该用户
  if (logEntry.source === 'Auth') {
    if (logEntry.message && logEntry.message.includes(`[${currentUsername}]`)) {
      return true;
    }
  }

  // 2. 如果是云电脑任务/心跳日志，必须严格匹配该用户自己名下的云电脑账号名称或手机号
  const ownedAccounts = appConfig.accounts.filter(a => a.ownerId === session.userId);
  const ownedAccNames = ownedAccounts.map(a => a.name).filter(Boolean);
  const ownedAccUsers = ownedAccounts.map(a => a.user).filter(Boolean);
  
  if (logEntry.accountName && (ownedAccNames.includes(logEntry.accountName) || ownedAccUsers.includes(logEntry.accountName))) {
    return true;
  }
  for (const name of ownedAccNames) {
    if (logEntry.message && logEntry.message.includes(`[${name}]`)) return true;
  }
  for (const u of ownedAccUsers) {
    if (logEntry.message && logEntry.message.includes(`[${u}]`)) return true;
  }

  return false;
}

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex').toLowerCase();
}

// 带超时保护的网络请求 (防止上游网关偶发挂起导致保活循环永久阻塞)
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex').toLowerCase();
}

function generateDeviceCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return 'web_' + s;
}

// SSRF 防护：校验 URL 是否为安全的外部公共 HTTP/HTTPS 地址
function isPrivateIpOrHost(hostname) {
  const h = (hostname || '').toLowerCase().trim();
  if (!h) return true;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;

  if (net.isIPv4(h)) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 127) return true; // 127.0.0.0/8 loopback
    if (parts[0] === 10) return true;  // 10.0.0.0/8 private
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // 172.16.0.0/12 private
    if (parts[0] === 192 && parts[1] === 168) return true; // 192.168.0.0/16 private
    if (parts[0] === 169 && parts[1] === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (parts[0] === 0) return true;   // 0.0.0.0/8 current network
  }

  if (net.isIPv6(h)) {
    if (h === '::1' || h === '::') return true;
    if (h.startsWith('fe80:')) return true; // link-local
    if (h.startsWith('fc00:') || h.startsWith('fd00:')) return true; // ULA
  }

  return false;
}

function isValidWebhookTarget(channel, rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'string') return false;
  const target = rawTarget.trim();
  if (!target) return false;

  const ch = channel || 'webhook';
  // Token 型推送渠道 (向平台官方公共 API 发送请求)
  if (ch === 'serverchan' || ch === 'pushplus') {
    return /^[\w\-]{6,128}$/.test(target);
  }
  if (ch === 'telegram') {
    // 格式 botToken@chatId
    return /^[\w\-:]+@[\w\-]+$/.test(target);
  }

  // 钉钉支持输入纯 access_token (32~128位字符)
  if (ch === 'dingtalk' && /^[a-zA-Z0-9_\-]{32,128}$/.test(target)) {
    return true;
  }

  // URL 型推送渠道 (webhook, qywx, dingtalk, feishu, bark)
  try {
    // 剥离可能附带的 @SEC... 密钥后缀以供 URL 校验
    const checkUrl = target.split('@SEC')[0].trim();
    const u = new URL(checkUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (isPrivateIpOrHost(u.hostname)) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function isValidWebhookUrl(rawUrl) {
  return isValidWebhookTarget('webhook', rawUrl);
}

// 资源归属权鉴权辅助：确保用户只能管理自己名下的账号，admin 可管理全部
function canUserAccessAccount(session, account) {
  if (!session || !account) return false;
  if (session.role === 'admin') return true;
  return account.ownerId === session.userId;
}


// 双平台通用原子文件写入函数 (防断电/防崩溃截断：先写临时文件再原子重命名替换)
function atomicWriteFileSync(filePath, content, encoding = 'utf8', mode = undefined) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`);
  const opts = mode ? { encoding, mode } : { encoding };
  fs.writeFileSync(tmpPath, content, opts);
  try {
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      // Windows 平台在文件占用瞬间 renameSync 可能抛 EPERM，回退为 copyFileSync 替换后清理临时文件
      fs.copyFileSync(tmpPath, filePath);
      try { fs.unlinkSync(tmpPath); } catch (e) {}
    }
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}
    throw err;
  }
}

// AES-256-GCM 密码强加密与安全落盘 (支持主密钥与备份密钥双重容灾互保)
const MASTER_KEY_FILE = path.join(DATA_DIR, '.master.key');
const MASTER_KEY_BAK_FILE = path.join(DATA_DIR, '.master.key.bak');

function getOrCreateMasterKey() {
  // 1. 优先从主密钥文件读取
  if (fs.existsSync(MASTER_KEY_FILE)) {
    try {
      const raw = fs.readFileSync(MASTER_KEY_FILE, 'utf8').trim();
      if (raw.length === 64) {
        // 同步刷新备份密钥
        try { atomicWriteFileSync(MASTER_KEY_BAK_FILE, raw, 'utf8', 0o600); } catch (e) {}
        return Buffer.from(raw, 'hex');
      }
    } catch (e) {}
  }

  // 2. 主密钥损坏或丢失时，自动从备份密钥恢复
  if (fs.existsSync(MASTER_KEY_BAK_FILE)) {
    try {
      const raw = fs.readFileSync(MASTER_KEY_BAK_FILE, 'utf8').trim();
      if (raw.length === 64) {
        try { atomicWriteFileSync(MASTER_KEY_FILE, raw, 'utf8', 0o600); } catch (e) {}
        console.log('🛡️ [安全自愈] 主密钥文件异常，已成功从备份密钥 (.master.key.bak) 恢复！');
        return Buffer.from(raw, 'hex');
      }
    } catch (e) {}
  }

  // 3. 首次全新初始化：生成 32 字节主密钥并双写持久化
  const newKey = crypto.randomBytes(32);
  const hexKey = newKey.toString('hex');
  try {
    atomicWriteFileSync(MASTER_KEY_FILE, hexKey, 'utf8', 0o600);
    atomicWriteFileSync(MASTER_KEY_BAK_FILE, hexKey, 'utf8', 0o600);
  } catch (e) {}
  return newKey;
}

const masterKey = getOrCreateMasterKey();

function encryptPassword(plainText) {
  if (!plainText || typeof plainText !== 'string') return '';
  if (plainText.startsWith('ENC:')) return plainText; // 避免重复加密
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
    let enc = cipher.update(plainText, 'utf8', 'hex');
    enc += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return 'ENC:' + iv.toString('hex') + ':' + authTag + ':' + enc;
  } catch (e) {
    return plainText;
  }
}

function decryptPassword(cipherText) {
  if (!cipherText || typeof cipherText !== 'string') return '';
  if (!cipherText.startsWith('ENC:')) return cipherText; // 兼容历史明文
  try {
    const parts = cipherText.split(':');
    if (parts.length !== 4) return cipherText;
    const iv = Buffer.from(parts[1], 'hex');
    const authTag = Buffer.from(parts[2], 'hex');
    const encrypted = parts[3];
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
    decipher.setAuthTag(authTag);
    let dec = decipher.update(encrypted, 'hex', 'utf8');
    dec += decipher.final('utf8');
    return dec;
  } catch (e) {
    return cipherText;
  }
}

function getDefaultConfig() {
  return {
    version: '1.0.0',
    settings: {
      webPort: PORT,
      keepAliveSeconds: 60,
      pulseIntervalSeconds: 30,
      allowRegistration: false, // 默认不开放注册，必须由管理员后台手动开启
      defaultQuota: 2,         // 普通用户默认配额 2 台
      cron: {
        executeTime: '01:20',
        enableSubCron: false,
        signCron: '0 2 * * *',
        aiChatCron: '0 3,20 * * *',
        cloudHangCron: '0 4,6 * * *',
        redeemCron: '0 7 * * *'
      },
      notify: {
        enabled: false,
        channel: 'webhook',
        webhookUrl: ''
      },
      systemTitle: 'teleai · ctyun · AI云电脑 · 会话保活中心',
      systemSubtitle: '多账号长连接保活守护 · 多运营商支持 · 每日签到打卡 · 智能挂机'
    },
    users: [],
    accounts: []
  };
}

function loadConfig() {
  const BAK_FILE = CONFIG_FILE + '.bak';
  let cfg = null;
  let loadedFromBak = false;

  // 1. 尝试从主配置文件加载
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const content = fs.readFileSync(CONFIG_FILE, 'utf8').trim();
      if (content) {
        cfg = JSON.parse(content);
      } else {
        console.warn('⚠️ [配置检查] 主配置文件 app_config.json 为空 (0 字节)');
      }
    } catch (e) {
      console.error('⚠️ [配置损坏] 主配置文件 app_config.json 解析失败:', e.message);
      // 保护现场：绝不直接销毁损坏文件！
      try {
        const corruptBak = path.join(DATA_DIR, `app_config.corrupt.${Date.now()}.json`);
        fs.copyFileSync(CONFIG_FILE, corruptBak);
        console.warn(`⚠️ [安全保护] 已将损坏的配置现场安全备份至: ${corruptBak}`);
      } catch (err) {}
    }
  }

  // 2. 如果主配置损坏、为空或关键数据结构缺失，尝试从自动备份文件 .bak 恢复！
  if ((!cfg || (!Array.isArray(cfg.users) && !Array.isArray(cfg.accounts))) && fs.existsSync(BAK_FILE)) {
    try {
      const bakContent = fs.readFileSync(BAK_FILE, 'utf8').trim();
      if (bakContent) {
        const bakCfg = JSON.parse(bakContent);
        if (bakCfg && (Array.isArray(bakCfg.users) || Array.isArray(bakCfg.accounts))) {
          cfg = bakCfg;
          loadedFromBak = true;
          console.log('🛡️ [容灾自愈] 检测到主配置异常，已成功从自动备份文件 (app_config.json.bak) 完美恢复全量配置！');
        }
      }
    } catch (e) {
      console.error('读取备份配置文件失败:', e);
    }
  }

  // 3. 如果成功获取到配置 (无论是主配置还是备份恢复)
  if (cfg && (cfg.settings || cfg.accounts || cfg.users)) {
    const defaultSettings = getDefaultConfig().settings;
    if (!cfg.settings) {
      cfg.settings = defaultSettings;
    } else {
      cfg.settings = { ...defaultSettings, ...cfg.settings };
    }
    if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
    if (!Array.isArray(cfg.users)) cfg.users = [];

    // 兼容历史版本：将 settings.notify 自动无损同步至 admin 账号作为其私有通知，保证已有配置不丢失
    if (cfg.settings?.notify && cfg.settings.notify.enabled) {
      const adminUser = cfg.users.find(u => u.username === 'admin' || u.role === 'admin');
      if (adminUser && !adminUser.notify) {
        adminUser.notify = { ...cfg.settings.notify };
      }
    }
    // 默认已有账号归属 admin；本面板只保留星辰AI云电脑，旧数据一律按 teleai 归位
    cfg.accounts.forEach(a => {
      if (!a.ownerId) a.ownerId = 'u_admin';
      if (!a.platform) a.platform = 'teleai';
      if (a.password) a.password = decryptPassword(a.password);
      // 星辰AI云电脑的会话令牌与密码同级：落盘加密、载入解密
      if (a.token) a.token = decryptPassword(a.token);
    });

    // 如果是从备份恢复的，立即原子回写主配置文件修复现场
    if (loadedFromBak) {
      saveConfig(cfg);
    } else {
      // 主配置正常，原子同步刷新备份文件
      try {
        const diskClone = JSON.parse(JSON.stringify(cfg));
        if (Array.isArray(diskClone.accounts)) {
          for (const a of diskClone.accounts) {
            if (a.password) a.password = encryptPassword(a.password);
            if (a.token) a.token = encryptPassword(a.token);
          }
        }
        atomicWriteFileSync(BAK_FILE, JSON.stringify(diskClone, null, 2), 'utf8');
      } catch (e) {}
    }
    return cfg;
  }

  // 4. 只有在首次全新安装时（既无主配置，也无备份），才初始化默认配置
  console.log('ℹ️ [系统初始化] 未检测到已有配置文件，正在初始化全新运行环境...');
  const defaultCfg = getDefaultConfig();
  saveConfig(defaultCfg);
  return defaultCfg;
}

function saveConfig(cfg) {
  try {
    const configToSave = cfg || appConfig;
    
    // 安全深拷贝用于加密落盘，内存中的密码仍然由各功能使用
    const diskClone = JSON.parse(JSON.stringify(configToSave));
    if (Array.isArray(diskClone.accounts)) {
      for (const a of diskClone.accounts) {
        if (a.password) {
          a.password = encryptPassword(a.password);
        }
        if (a.token) {
          a.token = encryptPassword(a.token);
        }
      }
    }

    const jsonStr = JSON.stringify(diskClone, null, 2);
    // 1. 原子写入主配置文件 (防崩溃/防断电截断)
    atomicWriteFileSync(CONFIG_FILE, jsonStr, 'utf8');

    // 2. 自动同步持久化备份文件 (app_config.json.bak)
    if (Array.isArray(diskClone.accounts) || Array.isArray(diskClone.users)) {
      try {
        const BAK_FILE = CONFIG_FILE + '.bak';
        atomicWriteFileSync(BAK_FILE, jsonStr, 'utf8');
      } catch (e) {}
    }

    // 3. accounts.json 同样加密保护并原子写入
    const active = (configToSave.accounts || [])
      .filter(a => a.enabled !== false && a.features?.keepAlive !== false)
      .map(a => ({
        name: a.name || a.user,
        user: a.user,
        password: encryptPassword(a.password),
        deviceCode: a.deviceCode
      }));
    const ctyunJson = {
      keepAliveSeconds: configToSave.settings?.keepAliveSeconds || 60,
      accounts: active
    };
    atomicWriteFileSync(ACCOUNTS_JSON, JSON.stringify(ctyunJson, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('保存配置失败:', e);
    return false;
  }
}

let appConfig = loadConfig();

// 初始化多用户管理器
// 【2026-09-28】"30 天内免登录"的落盘存储：只有勾选免登录的会话会写这里（原子写 + 0600），
// 容器重启后由 AuthManager.restoreSessions() 恢复 —— 在此之前会话是纯内存，重启即全丢。
const AUTH_SESSIONS_FILE = path.join(DATA_DIR, 'auth_sessions.json');
const authSessionStore = {
  load: () => {
    try { return JSON.parse(fs.readFileSync(AUTH_SESSIONS_FILE, 'utf8')); } catch (e) { return null; }
  },
  save: (obj) => {
    try {
      // 空表直接删除文件，避免残留空壳；写入失败必须静默降级（绝不因会话落盘失败拖垮登录）
      if (!obj || Object.keys(obj).length === 0) {
        if (fs.existsSync(AUTH_SESSIONS_FILE)) fs.unlinkSync(AUTH_SESSIONS_FILE);
        return;
      }
      atomicWriteFileSync(AUTH_SESSIONS_FILE, JSON.stringify(obj, null, 2), 'utf8', 0o600);
    } catch (e) { /* 磁盘不可写时仅内存生效 */ }
  }
};
const authManager = new AuthManager({
  get config() { return appConfig; },
  saveConfig: () => saveConfig(appConfig),
  sessionStore: authSessionStore
});

// ==========================================================
// 星辰AI云电脑客户端实例池
// ==========================================================

const clientInstances = new Map();


function getClient(acc) {
  if (!clientInstances.has(acc.id)) {
    // 本平台现只保留「星辰AI云电脑」（TeleAI / TeleAgent）：官方开放平台会话令牌直连
    const client = new TeleaiClient(acc, {
      appendLog,
      sendNotification: () => {},
      saveConfig: () => saveConfig(appConfig)
    });
    // 首次接入先同步云端实例视图（失败不阻塞进程启动）
    client.refreshDesktops().catch(() => {});
    clientInstances.set(acc.id, client);
  } else {
    clientInstances.get(acc.id).account = acc;
  }
  return clientInstances.get(acc.id);
}

function initAllKeepAlive() {
  for (const acc of appConfig.accounts) {
    if (acc.enabled && acc.features?.keepAlive !== false) {
      const client = getClient(acc);
      client.refreshDesktops().then(() => client.startKeepAliveWorker()).catch(() => {});
    }
  }
}

if (require.main === module) {
  setTimeout(initAllKeepAlive, 2000);
}

// 初始化定时任务调度中心
const taskScheduler = new TaskScheduler({
  getAccounts: () => appConfig.accounts,
  getSettings: () => appConfig.settings,
  getClient: (acc) => getClient(acc),
  appendLog: (src, msg, lvl) => appendLog(src, msg, lvl),
  sendNotification: () => {},
  saveConfig: () => saveConfig(appConfig)
});
if (require.main === module) {
  setTimeout(() => taskScheduler.start(), 3000);
}

// ==========================================================
// HTTP 路由与 API 服务
// ==========================================================
function jsonResponse(res, data, statusCode = 200) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
  });
  res.end(JSON.stringify(data));
}

function serveStatic(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('File Not Found');
    } else {
      let content = data;
      // 若返回 HTML，动态将当前最新的系统主标题与副标题注入模板，杜绝页面刷新时回跳闪烁！
      if (contentType.includes('text/html')) {
        let htmlStr = data.toString('utf8');
        const currentTitle = appConfig.settings?.systemTitle || 'teleai · ctyun · AI云电脑 · 会话保活中心';
        const currentSubtitle = appConfig.settings?.systemSubtitle || '多账号长连接保活守护 · 多运营商支持 · 每日签到打卡 · 智能挂机';
        htmlStr = htmlStr.replace(/<h1 id="main-system-title">[^<]*<\/h1>/, `<h1 id="main-system-title">${currentTitle}<\/h1>`);
        htmlStr = htmlStr.replace(/(<p style="font-size: 13px; color: var\(--text-muted\); margin-top: 2px;">)[^<]*(<\/p>)/, `$1${currentSubtitle}$2`);
        htmlStr = htmlStr.replace(/<title>[^<]*<\/title>/, `<title>${currentTitle} - 多账号保活控制台<\/title>`);
        content = Buffer.from(htmlStr, 'utf8');
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store, must-revalidate'
      });
      res.end(content);
    }
  });
}

function parseJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (e) {
        resolve({});
      }
    });
  });
}

function getSessionFromReq(req, parsedUrl = null) {
  const authHeader = req.headers['authorization'] || '';
  let token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token && parsedUrl) {
    token = parsedUrl.searchParams.get('token') || '';
  }
  if (!token && req.headers.cookie) {
    const m = req.headers.cookie.match(/(?:^|;\s*)token=([^;]+)/);
    if (m) token = decodeURIComponent(m[1]);
  }
  const session = authManager.verifySession(token);
  if (session) {
    session.token = token;
  }
  return session;
}


const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = parsedUrl.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
    });
    res.end();
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    serveStatic(res, path.join(STATIC_DIR, 'index.html'), 'text/html');
    return;
  }
  if (pathname.startsWith('/static/')) {
    const rel = pathname.substring(8);
    const file = path.join(STATIC_DIR, rel);
    if (fs.existsSync(file)) {
      let type = 'text/plain';
      if (rel.endsWith('.css')) type = 'text/css; charset=utf-8';
      else if (rel.endsWith('.js')) type = 'application/javascript; charset=utf-8';
      else if (rel.endsWith('.html')) type = 'text/html; charset=utf-8';
      // 头像库等图片资源：缺 MIME 会导致部分浏览器拒绝按图片渲染
      else if (/\.(jpe?g)$/i.test(rel)) type = 'image/jpeg';
      else if (/\.png$/i.test(rel)) type = 'image/png';
      else if (/\.webp$/i.test(rel)) type = 'image/webp';
      else if (/\.gif$/i.test(rel)) type = 'image/gif';
      else if (/\.svg$/i.test(rel)) type = 'image/svg+xml';
      serveStatic(res, file, type);
    } else {
      // 星辰单平台：本地不存在即 404，不再回源天翼云官方站点
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
    return;
  }

  // 2. 实时日志 SSE 流与历史日志获取 (权限严格隔离：未登录完全不可看，普通用户仅看自己账号)
  if (pathname === '/api/logs' && req.method === 'GET') {
    const session = getSessionFromReq(req, parsedUrl);
    if (!session) {
      jsonResponse(res, []);
      return;
    }
    const filtered = logs.filter(l => canUserSeeLog(session, l)).slice(-200);
    jsonResponse(res, filtered);
    return;
  }

  // 一键清空持久化历史日志 API
  if (pathname === '/api/logs/clear' && req.method === 'POST') {
    const session = getSessionFromReq(req, parsedUrl);
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再操作' }, 401);
      return;
    }

    if (session.role === 'admin') {
      logs.length = 0;
    } else {
      // 普通用户只清除自身可见日志
      for (let i = logs.length - 1; i >= 0; i--) {
        if (canUserSeeLog(session, logs[i])) {
          logs.splice(i, 1);
        }
      }
    }

    appendLog('System', `用户 [${session.username}] 执行了一键清空历史日志`, 'info');
    jsonResponse(res, { success: true, message: '历史日志已彻底清空！' });
    return;
  }

  if (pathname === '/api/logs/stream') {
    const session = getSessionFromReq(req, parsedUrl);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*'
    });
    // 立即下发初始心跳
    res.write(': connected\n\n');

    const recent = logs.filter(l => canUserSeeLog(session, l)).slice(-80);
    for (const log of recent) {
      res.write(`data: ${JSON.stringify(log)}\n\n`);
    }
    const clientObj = { res, session };
    sseClients.add(clientObj);

    // 每 15 秒主动下发一次 SSE 注释保持活跃，防止浏览器因静默判定连接超时
    const pingTimer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch (e) {
        clearInterval(pingTimer);
        sseClients.delete(clientObj);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(pingTimer);
      sseClients.delete(clientObj);
    });
    return;
  }

  // 3. 用户系统 (登录、注册、修改个人密码、当前用户状态)
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const body = await parseJsonBody(req);
    const remember = body.remember === true; // "30 天内免登录"勾选 ⇒ 会话落盘 + 前端持久存储
    const result = authManager.login(body.username, body.password, remember);
    if (result.success) {
      appendLog('Auth', `用户 [${body.username}] 登录成功${remember ? '（已勾选 30 天内免登录）' : ''}`, 'info');
      jsonResponse(res, result);
    } else {
      jsonResponse(res, result, 400);
    }
    return;
  }

  // 登出：显式销毁会话（免登录会话必须同时从磁盘清除，否则重启后仍有效）。
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    const session = getSessionFromReq(req);
    if (session && session.token) {
      authManager.destroySession(session.token);
      appendLog('Auth', `用户 [${session.username}] 已退出登录（会话已吊销）`, 'info');
    }
    jsonResponse(res, { success: true, message: '已退出登录' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/auth/register') {
    const body = await parseJsonBody(req);
    const result = authManager.register(body.username, body.password);
    if (result.success) {
      appendLog('Auth', `新用户 [${body.username}] 注册成功 (默认配额: ${result.user.maxQuota}台)`, 'success');
      jsonResponse(res, result, 201);
    } else {
      jsonResponse(res, result, 400);
    }
    return;
  }

  // 个人修改密码
  if (req.method === 'POST' && pathname === '/api/auth/change-password') {
    const session = getSessionFromReq(req);
    if (!session) {
      jsonResponse(res, { error: '未登录' }, 401);
      return;
    }
    const body = await parseJsonBody(req);
    const newPwd = (body.newPassword || '').trim();
    if (!newPwd || newPwd.length < 5) {
      jsonResponse(res, { error: '新密码长度至少5位' }, 400);
      return;
    }
    authManager.updateUserPassword(session.userId, newPwd);
    appendLog('Auth', `用户 [${session.username}] 修改了自己的登录密码`, 'info');
    jsonResponse(res, { success: true, message: '密码修改成功' });
    return;
  }

  // 个人修改头像（支持文字/Emoji，也支持 `img:https://...` 形式的图片链接头像；空值 = 恢复默认首字母）
  if (req.method === 'POST' && pathname === '/api/auth/change-avatar') {
    const session = getSessionFromReq(req);
    if (!session) {
      jsonResponse(res, { error: '未登录' }, 401);
      return;
    }
    const body = await parseJsonBody(req);
    const newAvatar = String(body.avatar == null ? '' : body.avatar).trim();

    // 上传头像走 dataURL（前端已裁成 256×256 JPEG，约 20~60KB），因此上限放宽到 200KB；
    // 文字头像仍限 6 个字符。普通外链最多 500 字符。
    if (newAvatar.length > 200000) {
      jsonResponse(res, { error: '头像内容过长（上传图片请控制在 8MB 以内）' }, 400);
      return;
    }
    if (newAvatar.toLowerCase().startsWith('img:')) {
      const url = newAvatar.slice(4).trim();
      // 三类合法图片来源：① http/https 外链；② 面板自带头像库；③ 本地上传后的 dataURL
      const isRemote = /^https?:\/\/[^\s"'<>]+$/i.test(url);
      const isLocalLib = /^\/static\/avatars\/[\w.-]+\.(jpg|jpeg|png|webp|gif)$/i.test(url) && !url.includes('..');
      const isDataUrl = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(url);
      if (!isRemote && !isLocalLib && !isDataUrl) {
        jsonResponse(res, { error: '图片地址不合法，需为 http(s) 直链、头像库内置图片或上传的图片数据' }, 400);
        return;
      }
      if (!isDataUrl && url.length > 500) {
        jsonResponse(res, { error: '图片链接过长（最多 500 字符）' }, 400);
        return;
      }
    } else if (newAvatar.length > 6) {
      jsonResponse(res, { error: '文字头像最多 6 个字符' }, 400);
      return;
    }

    const ok = authManager.updateUserAvatar(session.userId, newAvatar);
    if (ok) {
      let logDesc = newAvatar;
      if (newAvatar.toLowerCase().startsWith('img:')) {
        const u = newAvatar.slice(4);
        logDesc = /^data:image\//i.test(u)
          ? `[上传图片 ${Math.round(u.length / 1024)}KB]`
          : `[图片] ${u.slice(0, 84)}`;
      }
      appendLog('Auth', newAvatar
        ? `用户 [${session.username}] 更新了个性化头像: ${logDesc}`
        : `用户 [${session.username}] 清空了自定义头像，恢复默认首字母`, 'info');
      jsonResponse(res, { success: true, avatar: newAvatar });
    } else {
      jsonResponse(res, { error: '用户不存在' }, 404);
    }
    return;
  }

  // 管理员修改自身用户名
  if (req.method === 'POST' && pathname === '/api/auth/change-username') {
    const session = getSessionFromReq(req);
    if (!session || session.role !== 'admin') {
      jsonResponse(res, { error: '权限不足：仅管理员可修改用户名' }, 403);
      return;
    }
    const body = await parseJsonBody(req);
    const newUsername = (body.newUsername || '').trim();
    const oldUsername = session.username;
    const updateRes = authManager.updateAdminUsername(oldUsername, newUsername);
    if (updateRes.success) {
      appendLog('Auth', `管理员用户名已从 [${oldUsername}] 修改为 [${newUsername}]`, 'warning');
      jsonResponse(res, updateRes);
    } else {
      jsonResponse(res, updateRes, 400);
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const session = getSessionFromReq(req);
    if (session) {
      const user = authManager.getUserById(session.userId);
      const accountsCount = appConfig.accounts.filter(a => a.ownerId === session.userId).length;
      jsonResponse(res, {
        isLoggedIn: true,
        systemTitle: appConfig.settings?.systemTitle || 'teleai · ctyun · AI云电脑 · 会话保活中心',
        systemSubtitle: appConfig.settings?.systemSubtitle || '多账号长连接保活守护 · 多运营商支持 · 每日签到打卡 · 智能挂机',
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          maxQuota: user.maxQuota,
          avatar: user.avatar || '',
          accountsCount
        }
      });
    } else {
      // 默认提供全局未登录或 admin 访客视图
      jsonResponse(res, {
        isLoggedIn: false,
        allowRegistration: appConfig.settings?.allowRegistration === true,
        defaultQuota: appConfig.settings?.defaultQuota || 2,
        systemTitle: appConfig.settings?.systemTitle || 'teleai · ctyun · AI云电脑 · 会话保活中心',
        systemSubtitle: appConfig.settings?.systemSubtitle || '多账号长连接保活守护 · 多运营商支持 · 每日签到打卡 · 智能挂机'
      });
    }
    return;
  }

  // 5. 管理员用户管理 API
  if (pathname.startsWith('/api/admin/users')) {
    const session = getSessionFromReq(req);
    // 严格鉴权：未登录返回 401，非管理员返回 403
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再操作' }, 401);
      return;
    }
    if (session.role !== 'admin') {
      jsonResponse(res, { error: '权限不足：仅管理员可访问' }, 403);
      return;
    }

    if (req.method === 'GET') {
      jsonResponse(res, authManager.getUsers());
      return;
    }

    // 管理员直接添加成员（不受"开放自助注册"开关限制，可指定初始配额）
    if (req.method === 'POST' && (pathname === '/api/admin/users' || pathname === '/api/admin/users/')) {
      const body = await parseJsonBody(req);
      const result = authManager.createUser(body.username, body.password, body.maxQuota);
      if (result.success) {
        appendLog('Admin', `管理员新建了成员 [${result.user.username}]（配额 ${result.user.maxQuota} 台）`, 'success');
        jsonResponse(res, result, 201);
      } else {
        jsonResponse(res, { error: result.error }, 400);
      }
      return;
    }

    if (req.method === 'PUT' && pathname.includes('/quota')) {
      const userId = pathname.split('/')[4];
      const body = await parseJsonBody(req);
      const ok = authManager.updateUserQuota(userId, body.maxQuota);
      if (ok) {
        appendLog('Admin', `管理员调整了用户 [${userId}] 的云电脑添加配额为 ${body.maxQuota} 台`, 'info');
        jsonResponse(res, { success: true });
      } else {
        jsonResponse(res, { error: '用户不存在' }, 404);
      }
      return;
    }

    // 管理员重置或修改任意用户密码
    if (req.method === 'PUT' && pathname.includes('/password')) {
      const userId = pathname.split('/')[4];
      const body = await parseJsonBody(req);
      const newPwd = (body.newPassword || '').trim();
      if (!newPwd || newPwd.length < 5) {
        jsonResponse(res, { error: '新密码长度至少5位' }, 400);
        return;
      }
      const ok = authManager.updateUserPassword(userId, newPwd);
      if (ok) {
        appendLog('Admin', `管理员修改了用户 [${userId}] 的登录密码`, 'warning');
        jsonResponse(res, { success: true, message: '用户密码已更新' });
      } else {
        jsonResponse(res, { error: '用户不存在' }, 404);
      }
      return;
    }

    if (req.method === 'DELETE') {
      const userId = pathname.split('/')[4];
      const ok = authManager.deleteUser(userId);
      if (ok) {
        appendLog('Admin', `管理员删除了用户: ${userId}`, 'warning');
        jsonResponse(res, { success: true });
      } else {
        jsonResponse(res, { error: '删除失败或不允许删除管理员' }, 400);
      }
      return;
    }
  }

  // 6. 统计状态
  if (req.method === 'GET' && pathname === '/api/status') {
    const session = getSessionFromReq(req);
    // 未登录访客不暴露账号统计数据
    if (!session) {
      jsonResponse(res, {
        accountsTotal: 0,
        onlineKeepAlive: 0,
        signedToday: 0,
        currentTime: new Date().toISOString().replace('T', ' ').substring(0, 19),
        isGuest: true
      });
      return;
    }

    let visibleAccounts = appConfig.accounts;
    if (session.role !== 'admin') {
      visibleAccounts = appConfig.accounts.filter(a => a.ownerId === session.userId);
    }
    const total = visibleAccounts.length;
    const online = visibleAccounts.filter(a => a.stats?.keepAliveStatus === 'online').length;
    const today = getBeijingDateOnly();
    const signed = visibleAccounts.filter(a => a.stats?.lastSignTime && a.stats.lastSignTime.startsWith(today)).length;
    // 积分体系已随天翼云平台一并下线，此接口固定返回 0，保留仅为兼容旧前端
    let totalTodayEarned = 0;
    const pointsDetails = [];

    for (const a of visibleAccounts) {
      // 严格过滤：移动云电脑 / 移动公众 / 星辰AI云电脑 均无积分与任务中心，直接跳过积分统计与明细展示
      if (a.platform === 'ydpc' || a.platform === 'ecloud' || a.platform === 'teleai') continue;

      const client = clientInstances.get(a.id);
      const tasks = client?.metrics?.officialTasks || [];
      let accTodayPoints = 0;
      const completedTasks = [];

      for (const t of tasks) {
        let completedAt = '';
        if (t.name.includes('登录AI云电脑')) {
          completedAt = a.stats?.lastSignTime || '';
        } else if (t.name.includes('AI对话')) {
          completedAt = a.stats?.lastAiChatTime || '';
        } else if (t.name.includes('使用1小时')) {
          completedAt = a.stats?.lastHangTime || '';
        }

        const isDone = t.status === 2 || (t.total > 0 && t.current >= t.total);
        if (isDone) {
          const val = t.points || 100;
          accTodayPoints += val;
          completedTasks.push({
            name: t.name,
            points: val,
            completed: true,
            completedAt: completedAt || `${today} 08:00:00`
          });
        } else {
          completedTasks.push({
            name: t.name,
            points: 0,
            completed: false,
            progress: `${t.current}/${t.total}`,
            completedAt: ''
          });
        }
      }

      totalTodayEarned += accTodayPoints;
      pointsDetails.push({
        accountId: a.id,
        accountName: a.name || a.user,
        todayPoints: accTodayPoints,
        totalPoints: (client && client.metrics.userPoints) ? client.metrics.userPoints : (a.stats?.points || 0),
        tasks: completedTasks
      });
    }

    jsonResponse(res, {
      accountsTotal: total,
      onlineKeepAlive: online,
      signedToday: signed,
      totalEarnedPoints: totalTodayEarned,
      pointsDetails: pointsDetails,
      currentTime: getBeijingTimeString(),
      isGuest: false
    });
    return;
  }

  // 7. 账号列表（按多用户权限隔离过滤 + 附加实时运行态指标）
  if (req.method === 'GET' && pathname === '/api/accounts') {
    const session = getSessionFromReq(req);
    // 未登录访客直接返回空列表，禁止窥探任何云电脑信息！
    if (!session) {
      jsonResponse(res, []);
      return;
    }

    let userAccounts = appConfig.accounts;
    if (session.role !== 'admin') {
      userAccounts = appConfig.accounts.filter(a => a.ownerId === session.userId);
    }

    // 智能状态同步：确保运行态指标状态准确反映长连接和机器实际状态
    for (const acc of userAccounts) {
      const client = getClient(acc);
      if (client.lastSuccessDate) {
        const todayStr = getBeijingDateOnly();
        if (client.lastSuccessDate !== todayStr) {
          client.metrics.successCount = 0;
          client.lastSuccessDate = todayStr;
          if (acc.stats) {
            acc.stats.todaySuccessCount = 0;
            acc.stats.lastSuccessDate = todayStr;
          }
        }
      }

      if (acc.features?.keepAlive === false || acc.manualShutdown === true) {
        client.stopKeepAliveWorker();
        client.metrics.status = 'offline';
        client.metrics.cycleCountdown = client.metrics.keepAliveSeconds || 60;
      } else if (acc.enabled && acc.features?.keepAlive === true) {
        if (!client.workerRunning) {
          client.startKeepAliveWorker();
        }
        if (client.wsAlive) {
          client.metrics.status = 'online';
        }
      }
    }

    const enriched = userAccounts.map(acc => {
      const client = getClient(acc);
      if (acc.platform === 'teleai') {
        // 星辰AI云电脑：单机保活视图在序列化时现算（倒计时/最近脉冲必须新鲜）
        const teleaiDesktops = ((client.desktopsCache && client.desktopsCache.length > 0) ? client.desktopsCache : (acc.desktops || [])).map(d => {
          let keepAliveView = null;
          try {
            if (typeof client.describeDesktopKeepAlive === 'function') keepAliveView = client.describeDesktopKeepAlive(d);
          } catch (e) { keepAliveView = null; }
          return keepAliveView ? { ...d, keepAliveView } : { ...d };
        });
        return {
          ...acc,
          platform: 'teleai',
          // 登录令牌属于凭据：绝不随列表接口下发前端（编辑页留空即代表「不更换」）
          token: undefined,
          hasToken: !!acc.token,
          desktops: teleaiDesktops,
          vms: teleaiDesktops,
          pulseIntervalSeconds: parseInt(client.metrics?.keepAliveSeconds) || 300,
          webEntry: TELEAI_WEB_ENTRY,
          liveMetrics: { ...client.metrics, desktops: teleaiDesktops }
        };
      }
    });
    jsonResponse(res, enriched);
    return;
  }

  // 7.4 账号自由拖拽排序持久化 API
  if (req.method === 'POST' && pathname === '/api/accounts/reorder') {
    const session = getSessionFromReq(req);
    if (!session) { jsonResponse(res, { error: '未授权' }, 401); return; }
    const body = await parseJsonBody(req);
    const orderedIds = body.orderedIds;
    if (Array.isArray(orderedIds)) {
      const userAccounts = appConfig.accounts.filter(a => a.ownerId === session.userId);
      const otherAccounts = appConfig.accounts.filter(a => a.ownerId !== session.userId);
      const reordered = [];
      for (const id of orderedIds) {
        const found = userAccounts.find(a => a.id === id);
        if (found) reordered.push(found);
      }
      for (const a of userAccounts) {
        if (!reordered.includes(a)) reordered.push(a);
      }
      appConfig.accounts = [...otherAccounts, ...reordered];
      saveConfig(appConfig);
      jsonResponse(res, { success: true });
      return;
    }
    jsonResponse(res, { error: '参数错误' }, 400);
    return;
  }

  // 7.5 移动云图形验证码获取 API
  if (req.method === 'POST' && pathname === '/api/accounts/teleai/verify-token') {
    const session = getSessionFromReq(req);
    if (!session) { jsonResponse(res, { error: '未授权：请先登录控制台' }, 401); return; }

    const body = await parseJsonBody(req).catch(() => ({}));
    const token = String(body.token || '').trim();
    if (!token) { jsonResponse(res, { error: '请先填写星辰登录令牌 (x-token)' }, 400); return; }
    if (token.length < 16) { jsonResponse(res, { error: '令牌长度明显不合法，请检查是否复制完整' }, 400); return; }

    try {
      const probe = new TeleaiClient({ id: 'probe', name: body.name || '星辰账号', token, keepaliveInterval: 300 });
      const profile = await probe.fetchProfile();
      const desktops = await probe.refreshDesktops().catch(() => []);
      jsonResponse(res, {
        success: true,
        profile: {
          userId: profile.userId,
          userName: profile.userName,
          mobile: profile.mobile,
          avatar: profile.avatar
        },
        desktops,
        webEntry: TELEAI_WEB_ENTRY
      });
    } catch (e) {
      // 令牌被官方判无效时，按令牌形态给出可执行的下一步，而不是一句笼统的"失效"
      const msg = e instanceof TeleaiAuthError
        ? `令牌未被星辰接受。${diagnoseTokenShape(token)}`
        : (e.message || '令牌校验失败');
      appendLog(TELEAI_LOG_SOURCE, `星辰令牌校验失败: ${msg}`, 'error', '', 'teleai');
      jsonResponse(res, { error: msg, code: 'token_rejected' }, 400);
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/accounts/teleai/add') {
    const session = getSessionFromReq(req);
    if (!session) { jsonResponse(res, { error: '未授权：请先登录或注册账号后再添加云电脑！' }, 401); return; }

    const currentOwnerId = session.userId;
    const currentUser = authManager.getUserById(currentOwnerId);
    if (currentUser && currentUser.role !== 'admin') {
      const currentOwned = appConfig.accounts.filter(a => a.ownerId === currentOwnerId).length;
      const userMax = currentUser.maxQuota || 2;
      if (currentOwned >= userMax) {
        jsonResponse(res, { error: `已达到云电脑添加配额上限（当前配额: ${userMax}台），无法继续添加！请联系管理员提高配额。` }, 400);
        return;
      }
    }

    const body = await parseJsonBody(req).catch(() => ({}));
    const token = String(body.token || '').trim();
    const nameInput = String(body.name || '').trim();
    const keepaliveInterval = Math.max(60, parseInt(body.keepaliveInterval) || 300);
    if (!token) { jsonResponse(res, { error: '请先填写星辰登录令牌 (x-token)' }, 400); return; }

    try {
      const probe = new TeleaiClient({ id: 'probe', name: nameInput || '星辰账号', token, keepaliveInterval });
      const profile = await probe.fetchProfile();
      const userKey = profile.userId || profile.mobile || token.slice(-8);
      const name = nameInput || `星辰账号_${(profile.mobile || profile.userName || userKey).toString().slice(-4)}`;

      if (appConfig.accounts.some(a => a.platform === 'teleai' && a.user === userKey && a.ownerId === currentOwnerId)) {
        jsonResponse(res, { error: `星辰账号 ${name} 已存在，请勿重复添加！` }, 400);
        return;
      }

      const accId = 'ta_' + crypto.randomUUID().substring(0, 8);
      const newAcc = {
        id: accId,
        platform: 'teleai',
        ownerId: currentOwnerId,
        name,
        user: userKey,
        // 令牌与三个云电脑平台的密码同等对待：由 saveConfig 统一做 AES-256-GCM 落盘加密
        token,
        keepaliveInterval,
        enabled: true,
        bound: true,
        sessionExpired: false,
        profile: {
          userName: profile.userName,
          mobile: profile.mobile,
          avatar: profile.avatar
        },
        features: {
          keepAlive: true,
          autoSign: false,
          aiChat: false,
          cloudHang: false,
          autoRedeem: false,
          autoBoot: false
        },
        desktops: [],
        stats: { keepAliveStatus: 'offline', lastKeepAliveTime: '', lastError: '' },
        createdAt: new Date().toISOString()
      };

      const client = new TeleaiClient(newAcc, {
        appendLog,
        sendNotification: () => {},
        saveConfig: () => saveConfig(appConfig)
      });
      const desktops = await client.refreshDesktops().catch(() => []);

      appConfig.accounts.push(newAcc);
      clientInstances.set(newAcc.id, client);
      saveConfig(appConfig);
      client.startKeepAliveWorker();

      appendLog(TELEAI_LOG_SOURCE, `[${name}] 星辰AI云电脑账号添加成功（${desktops.length} 个云端节点），会话保活守护已启动`, 'success', name, 'teleai');
      jsonResponse(res, { success: true, account: { ...newAcc, token: undefined, hasToken: true }, desktops, profile: newAcc.profile }, 201);
    } catch (e) {
      const msg = e instanceof TeleaiAuthError
        ? `令牌未被星辰接受。${diagnoseTokenShape(token)}`
        : (e.message || '星辰账号添加失败');
      appendLog(TELEAI_LOG_SOURCE, `添加星辰AI云电脑账号失败: ${msg}`, 'error', nameInput || '', 'teleai');
      jsonResponse(res, { error: msg, code: 'token_rejected' }, 400);
    }
    return;
  }

  // 手动触发一次星辰会话保活（与定时心跳走同一代码路径，便于排障）
  if (req.method === 'POST' && pathname.startsWith('/api/accounts/') && pathname.endsWith('/teleai/pulse')) {
    const session = getSessionFromReq(req);
    if (!session) { jsonResponse(res, { error: '未授权' }, 401); return; }
    const accId = pathname.split('/')[3];
    const acc = appConfig.accounts.find(a => a.id === accId && a.platform === 'teleai');
    if (!acc) { jsonResponse(res, { error: '未找到该星辰AI云电脑账号' }, 404); return; }
    if (!canUserAccessAccount(session, acc)) { jsonResponse(res, { error: '权限不足：无权操作该账号' }, 403); return; }
    const client = getClient(acc);
    const out = await client.pulseOnce('手动');
    jsonResponse(res, { success: !!out.success, result: out, liveMetrics: client.metrics });
    return;
  }

  // 打开星辰云电脑：向官方要一条一次性连接链接（连接即拉起云端会话）
  if (req.method === 'POST' && pathname.startsWith('/api/accounts/') && pathname.endsWith('/teleai/connect')) {
    const session = getSessionFromReq(req);
    if (!session) { jsonResponse(res, { error: '未授权' }, 401); return; }
    const accId = pathname.split('/')[3];
    const acc = appConfig.accounts.find(a => a.id === accId && a.platform === 'teleai');
    if (!acc) { jsonResponse(res, { error: '未找到该星辰AI云电脑账号' }, 404); return; }
    if (!canUserAccessAccount(session, acc)) { jsonResponse(res, { error: '权限不足：无权操作该账号' }, 403); return; }
    try {
      const client = getClient(acc);
      const body = await parseJsonBody(req);
      const desktopId = (body.desktopId || '').trim();
      // 默认不长时间阻塞：前端拿状态自己轮询，避免整页卡在转圈上看不出进度
      const waitMs = body.wait === true ? Math.min(Number(body.waitMs) || 25000, 40000) : 0;
      const instances = await client.fetchInstances();
      const target = desktopId ? instances.find(i => String(i.id) === desktopId) : instances[0];
      if (!target) { jsonResponse(res, { error: '该账号下没有可用的云端实例' }, 404); return; }
      // 实例休眠时官方 connect 会直接甩 ECPC_1000（云电脑状态不是运行状态），所以先确保在跑
      const opened = await client.openInstance(String(target.id), { timeoutMs: waitMs, pollMs: 5000 });
      if (!opened.ok) {
        appendLog('TeleAI', `[${acc.name || acc.user}] 打开云电脑未就绪：${opened.statusText || ''}${opened.started ? '（已发起启动）' : ''}（实例 ${String(target.id).slice(0, 8)}）`, 'info', acc.name, 'teleai');
        jsonResponse(res, {
          error: opened.message,
          waking: !!opened.waking,
          started: !!opened.started,
          recycled: !!opened.recycled,
          status: opened.status,
          statusText: opened.statusText
        }, 409);
        return;
      }
      const info = opened.info || {};
      appendLog('TeleAI', `[${acc.name || acc.user}] 已向官方申请云电脑连接链接（实例 ${String(target.id).slice(0, 8)}）`, 'info', acc.name, 'teleai');
      jsonResponse(res, { success: true, connectUrl: info.connectURL || '', previewUrl: info.previewURL || '' });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 400);
    }
    return;
  }

  // 星辰实例状态（供前端在唤醒过程中轮询进度，不阻塞）
  if (req.method === 'GET' && pathname.startsWith('/api/accounts/') && pathname.endsWith('/teleai/instance-status')) {
    const session = getSessionFromReq(req);
    if (!session) { jsonResponse(res, { error: '未授权' }, 401); return; }
    const accId = pathname.split('/')[3];
    const acc = appConfig.accounts.find(a => a.id === accId && a.platform === 'teleai');
    if (!acc) { jsonResponse(res, { error: '未找到该星辰AI云电脑账号' }, 404); return; }
    if (!canUserAccessAccount(session, acc)) { jsonResponse(res, { error: '权限不足：无权操作该账号' }, 403); return; }
    try {
      const client = getClient(acc);
      const instances = await client.fetchInstances();
      const list = instances.map(it => ({
        id: String(it.id || ''),
        status: Number(it.status),
        statusReason: Number(it.statusReason),
        statusText: client.constructor.describeInstanceStatus(it).text,
        connectTimeout: Number(it.connectTimeout) || 0
      }));
      jsonResponse(res, { success: true, instances: list });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 400);
    }
    return;
  }

  // 8. 账号编辑（名称 / 保活周期 / 特性开关 / 星辰令牌重导入）
  if (req.method === 'PUT' && pathname.startsWith('/api/accounts/')) {
    const session = getSessionFromReq(req);
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再操作' }, 401);
      return;
    }

    const accId = pathname.split('/')[3];
    const acc = appConfig.accounts.find(a => a.id === accId);
    if (!acc) {
      jsonResponse(res, { error: '账号不存在' }, 404);
      return;
    }

    if (!canUserAccessAccount(session, acc)) {
      jsonResponse(res, { error: '权限不足：无权修改该云电脑账号' }, 403);
      return;
    }

    const body = await parseJsonBody(req);
    if (body.name) acc.name = body.name;
    if (body.user) acc.user = body.user;
    if (body.password) acc.password = body.password;
    if (body.accountType) acc.accountType = body.accountType;
    if (body.keepaliveInterval) acc.keepaliveInterval = body.keepaliveInterval;
    if (body.deviceCode) acc.deviceCode = body.deviceCode;
    if (body.displayConfig) acc.displayConfig = { ...acc.displayConfig, ...body.displayConfig };
    if (typeof body.enabled === 'boolean') acc.enabled = body.enabled;
    if (typeof body.bound === 'boolean') acc.bound = body.bound;
    if (body.features) acc.features = { ...acc.features, ...body.features };
    if (body.redeemConfig) acc.redeemConfig = { ...acc.redeemConfig, ...body.redeemConfig };
    if (body.stats) acc.stats = { ...acc.stats, ...body.stats };

    // 星辰AI云电脑：重新导入令牌时先校验再放行，避免把无效令牌写进存储
    if (acc.platform === 'teleai') {
      const client = getClient(acc);
      if (body.token) {
        const newToken = String(body.token).trim();
        if (!newToken) { jsonResponse(res, { error: '令牌不能为空' }, 400); return; }
        acc.token = newToken;
        acc.sessionExpired = false;
        client.account = acc;
        try {
          const profile = await client.fetchProfile();
          acc.profile = { userName: profile.userName, mobile: profile.mobile, avatar: profile.avatar };
          if (profile.userId) acc.user = profile.userId;
          appendLog(TELEAI_LOG_SOURCE, `[${acc.name}] 星辰登录令牌已更新并校验通过`, 'success', acc.name, 'teleai');
        } catch (e) {
          acc.sessionExpired = true;
          saveConfig(appConfig);
          jsonResponse(res, { error: (e instanceof TeleaiAuthError ? '令牌无效或已过期' : e.message) || '令牌校验失败' }, 400);
          return;
        }
      }
      await client.refreshDesktops().catch(() => {});
    }

    // 用户在界面上明确手动开启了保活开关：解除 manualShutdown 关机阻断
    if (body.features && body.features.keepAlive === true) {
      acc.manualShutdown = false;
    }

    saveConfig(appConfig);
    appendLog('System', `已更新账号配置: ${acc.name}`, 'info');

    const client = getClient(acc);

    // 如果用户关闭了挂机开关，若当前正处于挂机长连接会话中，立即主动断开并转入脉冲休眠
    if (body.features && body.features.cloudHang === false) {
      if (client.endCurrentSession) {
        client.endCurrentSession('User Disabled Hang Mode');
      }
      if (client.clearHangRetry) {
        client.clearHangRetry();
      }
    }

    if (acc.enabled && acc.features?.keepAlive === true) {
      if (!client.workerRunning) client.startKeepAliveWorker();
    } else {
      client.stopKeepAliveWorker();
    }

    jsonResponse(res, acc);
    return;
  }

  // 10. 管理员手动触发全量定时调度流程 API (立即以当前开关状态跑一遍)
  if (req.method === 'POST' && pathname === '/api/scheduler/trigger') {
    const session = getSessionFromReq(req);
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再操作' }, 401);
      return;
    }
    if (session.role !== 'admin') {
      jsonResponse(res, { error: '权限不足：仅管理员可手动触发全局调度流程' }, 403);
      return;
    }

    if (taskScheduler) {
      taskScheduler.runAllAccounts('manual_trigger');
      jsonResponse(res, { success: true, message: '全局定时任务流程已触发启动，请在控制台查看执行输出' });
    } else {
      jsonResponse(res, { error: '调度器实例未初始化' }, 500);
    }
    return;
  }

  // 10. 删除账号
  if (req.method === 'DELETE' && pathname.startsWith('/api/accounts/')) {
    const session = getSessionFromReq(req);
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再操作' }, 401);
      return;
    }

    const accId = pathname.split('/')[3];
    const acc = appConfig.accounts.find(a => a.id === accId);
    if (!acc) {
      jsonResponse(res, { error: '账号不存在' }, 404);
      return;
    }

    if (!canUserAccessAccount(session, acc)) {
      jsonResponse(res, { error: '权限不足：无权删除该云电脑账号' }, 403);
      return;
    }

    const idx = appConfig.accounts.findIndex(a => a.id === accId);
    if (idx >= 0) {
      const deleted = appConfig.accounts.splice(idx, 1)[0];
      const client = clientInstances.get(accId);
      if (client) client.stopKeepAliveWorker();
      clientInstances.delete(accId);

      saveConfig(appConfig);
      appendLog('System', `已删除账号: ${deleted.name}`, 'warning');
      jsonResponse(res, { success: true });
    } else {
      jsonResponse(res, { error: '账号不存在' }, 404);
    }
    return;
  }

  // 10.5 全局系统设置
  if (req.method === 'GET' && pathname === '/api/settings') {
    const session = getSessionFromReq(req);
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再操作' }, 401);
      return;
    }
    if (session.role !== 'admin') {
      jsonResponse(res, { error: '权限不足：仅超级管理员可查看全局系统设置' }, 403);
      return;
    }
    jsonResponse(res, appConfig.settings || {});
    return;
  }

  if (req.method === 'PUT' && pathname === '/api/settings') {
    const session = getSessionFromReq(req);
    // 严格鉴权：必须是已登录且角色为 admin，访客(未登录)返回 401，非管理员返回 403
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再修改全局系统设置' }, 401);
      return;
    }
    if (session.role !== 'admin') {
      jsonResponse(res, { error: '权限不足：仅超级管理员可修改全局系统设置' }, 403);
      return;
    }

    const body = await parseJsonBody(req);
    
    // SSRF 防御校验：检查 Webhook 地址合法性
    if (body.notify && body.notify.webhookUrl) {
      const targetUrl = String(body.notify.webhookUrl).trim();
      const channel = body.notify.channel || 'webhook';
      if (body.notify.enabled && !isValidWebhookTarget(channel, targetUrl)) {
        jsonResponse(res, { error: '安全拦截：禁止设置内网/私有IP或目标格式非法！' }, 400);
        return;
      }
    }

    appConfig.settings = { ...appConfig.settings, ...body };
    saveConfig(appConfig);
    appendLog('System', '全局设置已更新，定时调度与配置已即时热重载生效', 'info');

    // 联动热更新：重新装载定时调度器的触发时间点
    if (taskScheduler) {
      taskScheduler.scheduleNextRun();
      taskScheduler.checkStartupCatchup();
    }

    // 联动热更新：更新正在运行中所有云电脑客户端的保活重连周期并即时重设倒计时
    const newKeepSeconds = appConfig.settings.keepAliveSeconds || 60;
    for (const [id, client] of clientInstances.entries()) {
      if (client.resetCycleTimeout) {
        client.resetCycleTimeout(newKeepSeconds);
      } else {
        client.metrics.keepAliveSeconds = newKeepSeconds;
        client.metrics.cycleCountdown = newKeepSeconds;
      }
    }


    jsonResponse(res, appConfig.settings);
    return;
  }


  // 19. 配置导出与备份接口 (导出当前用户或管理员所有账号与设置)
  if (req.method === 'GET' && pathname === '/api/config/export') {
    const session = getSessionFromReq(req, parsedUrl);
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再导出配置' }, 401);
      return;
    }

    let exportAccounts = appConfig.accounts;
    if (session.role !== 'admin') {
      exportAccounts = appConfig.accounts.filter(a => a.ownerId === session.userId);
    }

    const exportData = {
      exportVersion: '2.1.3',
      exportTime: getBeijingTimeString(),
      exportedBy: session.username,
      role: session.role,
      settings: session.role === 'admin' ? appConfig.settings : undefined,
      accounts: exportAccounts.map(a => {
        if (a.platform === 'teleai') {
          // 星辰AI云电脑标准化导出：导出的是会话令牌（备份文件本身由用户自行保管）
          return {
            platform: 'teleai',
            name: a.name || a.user,
            user: a.user,
            token: a.token || '',
            keepaliveInterval: parseInt(a.keepaliveInterval) || 300,
            enabled: a.enabled !== false,
            features: a.features || { keepAlive: true },
            desktops: a.desktops || []
          };
        }
      })
    };

    appendLog('System', `用户 [${session.username}] 导出了 ${exportAccounts.length} 个账号的配置备份`, 'info');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="ctyun_config_backup_${Date.now()}.json"`,
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify(exportData, null, 2));
    return;
  }

  // 20. 配置导入与恢复接口 (支持追加或覆盖，导入后自动平滑重载保活长连接)
  if (req.method === 'POST' && pathname === '/api/config/import') {
    const session = getSessionFromReq(req, parsedUrl);
    if (!session) {
      jsonResponse(res, { error: '未授权：请登录后再导入配置' }, 401);
      return;
    }

    const body = await parseJsonBody(req);
    const importAccounts = Array.isArray(body.accounts) ? body.accounts : [];
    if (importAccounts.length === 0) {
      jsonResponse(res, { error: '导入失败：未在 JSON 文件中解析到合法的 accounts 数组' }, 400);
      return;
    }

    const mode = body.mode || 'merge'; // merge (合并新增) 或 overwrite (覆盖当前名下)
    const targetOwnerId = session.userId;
    const currentUser = authManager.getUserById(targetOwnerId);

    // 配额计算
    if (currentUser && currentUser.role !== 'admin') {
      const currentOwned = mode === 'overwrite' ? 0 : appConfig.accounts.filter(a => a.ownerId === targetOwnerId).length;
      if (currentOwned + importAccounts.length > (currentUser.maxQuota || 2)) {
        jsonResponse(res, {
          error: `导入失败：导入后账号数量 (${currentOwned + importAccounts.length}) 超出允许配额上限 (${currentUser.maxQuota}台)！`
        }, 400);
        return;
      }
    }

    if (mode === 'overwrite') {
      // 停止并清理当前用户原有保活
      const oldOwned = appConfig.accounts.filter(a => a.ownerId === targetOwnerId);
      oldOwned.forEach(o => {
        const cl = clientInstances.get(o.id);
        if (cl) cl.stopKeepAliveWorker();
        clientInstances.delete(o.id);
      });
      appConfig.accounts = appConfig.accounts.filter(a => a.ownerId !== targetOwnerId);
    }

    let importedCount = 0;
    for (const item of importAccounts) {
      if (!item.user) continue;
      // 本面板只支持星辰AI云电脑：其他平台的旧备份条目直接跳过
      if (item.platform && item.platform !== 'teleai') continue;


      const platformStr = 'teleai';

      // 只接受星辰AI云电脑的备份条目；其他平台的旧备份一律跳过（本面板已不再支持）
      const existing = appConfig.accounts.find(a => a.user === item.user && a.ownerId === targetOwnerId && a.platform === platformStr);
      if (existing) {
        existing.name = item.name || existing.name;
        if (item.token) { existing.token = item.token; existing.sessionExpired = false; }
        if (item.keepaliveInterval) existing.keepaliveInterval = parseInt(item.keepaliveInterval) || 300;
        if (item.features) existing.features = { ...existing.features, ...item.features };
        if (Array.isArray(item.desktops) && item.desktops.length > 0) existing.desktops = item.desktops;
        importedCount++;
        continue;
      }

      const id = 'ta_' + crypto.randomUUID().substring(0, 8);
      const newAcc = {
        id,
        platform: platformStr,
        ownerId: targetOwnerId,
        name: item.name || item.user,
        user: item.user,
        token: item.token || '',
        keepaliveInterval: parseInt(item.keepaliveInterval) || 300,
        enabled: item.enabled !== false,
        sessionExpired: !item.token,
        features: item.features || { keepAlive: true },
        desktops: item.desktops || [],
        stats: item.stats || {
          keepAliveStatus: 'offline',
          lastError: ''
        }
      };
      appConfig.accounts.push(newAcc);
      importedCount++;

      // 自动唤醒长连接保活（星辰单平台）
      const client = getClient(newAcc);
      client.refreshDesktops().then(() => {
        if (newAcc.enabled && newAcc.features?.keepAlive !== false && newAcc.token) {
          client.startKeepAliveWorker();
        }
      }).catch(() => {});
    }

    // 管理员导入时若带 settings 则一并更新
    if (session.role === 'admin' && body.settings && typeof body.settings === 'object') {
      appConfig.settings = { ...appConfig.settings, ...body.settings };
      appendLog('System', `⚠️ 备份文件包含系统设置，已一并还原 (保活周期: ${appConfig.settings.keepAliveSeconds}s / 脉冲间隔: ${(appConfig.settings.pulseIntervalSeconds || (appConfig.settings.pulseIntervalMinutes || 45) * 60)}秒 / 触发时间: ${appConfig.settings.cron?.executeTime || '01:20'})。如与预期不符，请前往「系统设置」核对调整。`, 'warning');
    }

    saveConfig(appConfig);
    appendLog('System', `用户 [${session.username}] 成功导入/恢复了 ${importedCount} 个云电脑配置`, 'success');
    jsonResponse(res, { success: true, importedCount, message: `成功导入 ${importedCount} 个账号配置并自动上线保活！` });
    return;
  }

  // 21. 重启保活守护
  if (req.method === 'POST' && pathname === '/api/keeper/restart') {
    appendLog('Keeper', '收到重启指令，正在重置所有保活周期...', 'warning');
    for (const [id, client] of clientInstances.entries()) {
      client.stopKeepAliveWorker();
    }
    setTimeout(initAllKeepAlive, 1500);
    jsonResponse(res, { message: '所有保活守护通道已重新初始化' });
    return;
  }

  jsonResponse(res, { error: 'Not Found' }, 404);
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    const isDockerEnv = fs.existsSync('/.dockerenv') || process.env.CTYUN_DATA_DIR === '/app/data';
    console.log(`===========================================================`);
    console.log(`🚀 星辰AI云电脑会话保活控制台已完全就绪！`);
    console.log(`👉 控制台访问地址: http://127.0.0.1:${PORT}`);
    console.log(`📁 数据存储目录: ${DATA_DIR} (${isDockerEnv ? 'Docker容器' : '物理机/虚拟机'})`);
    if (isDockerEnv) {
      try {
        const canary = path.join(DATA_DIR, '.volume_check');
        if (!fs.existsSync(canary)) {
          fs.writeFileSync(canary, `persisted_test=${new Date().toISOString()}\n`, 'utf8');
        }
      } catch (err) {
        console.warn(`⚠️ [存储警告] 数据目录 ${DATA_DIR} 写入异常，请检查宿主机挂载卷权限: ${err.message}`);
      }
    }
    console.log(`===========================================================`);
    const restoredLogs = bootstrapLogsFromDisk();
    if (restoredLogs > 0) console.log(`📜 已从磁盘回灌 ${restoredLogs} 条历史日志 (${LOG_DIR})`);
    appendLog('System', `控制台服务已就绪 · 加载 ${appConfig.accounts.length} 个账号 · 监听 ${PORT}`, 'success');
  });
}

module.exports = {
  appConfig,
  server,
  taskScheduler,
  initAllKeepAlive,
  inferLogPlatform
};
