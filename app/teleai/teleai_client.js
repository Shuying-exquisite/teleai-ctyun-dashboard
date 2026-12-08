'use strict';

/**
 * ☁️ 星辰AI云电脑（TeleAI · TeleAgent 星辰超级智能体）平台驱动
 * ================================================================
 * 官方入口：https://agent.teleai.com.cn/teleagent
 *
 * 【协议事实（逆向自官方 Web 客户端 2026-12 线上版本）】
 *   1. 登录走「天翼AI开放平台」统一认证（www.teleai.com.cn/teleai-api/upms）：
 *      OAuth2 授权码 → https://agent.teleai.com.cn/superCowork/sapi/cowork/auth 换取会话，
 *      会话最终以 Cookie `x-token=<令牌>` 落在 agent.teleai.com.cn 域下。
 *      该登录链路带滑块/图形人机校验（captchaVerification），纯服务端无法免交互完成，
 *      因此本驱动采用「官方会话令牌导入」：用户在浏览器登录后复制 x-token 交给控制台。
 *   2. 业务接口统一前缀：https://agent.teleai.com.cn/superCowork/sapi
 *      鉴权需要「Cookie  +  super agent 安全头」一整套，缺一不可（实测 2026-12 线上）：
 *        Cookie: x-token=<令牌>；请求头 x-token、x-timestamp（**秒级** Unix）、
 *        x-nonce（随机串）、x-superagent-device-id（稳定设备指纹）。
 *      只发 Cookie 会返回 401 + {"code":"4001","message":"当前令牌是否存在"}，极易误判成令牌失效；
 *      时间戳用毫秒会返回 40103「请检查您的系统时间」；缺头返回 40101。
 *   3. 云电脑以「极速云电脑(lite) / 专属云电脑(pro)」两条产品线登记在
 *      /api/v1/mobile/device/list?fromRole=web（必须带 fromRole，否则 40000）；
 *      online=false 表示当前没有在线实例——这是官方真实状态，不虚构 CPU/内存与运行时长。
 *   4. 平台没有天翼云那种「每日累加时长」概念，本驱动的保活 = **会话保活**：周期性请求
 *      官方快照接口并保持令牌活跃，避免会话/沙箱因长期无访问被回收。
 *
 * 【诚实口径】
 *   - 保活的有效性以官方接口连续成功为准，不做「已累加时长」这类无法证实的宣称；
 *   - 令牌失效（401/4001）会如实标记会话失效并停止重试，等待用户重新导入令牌。
 */

const crypto = require('crypto');

const SAPI_BASE = process.env.TELEAI_SAPI_BASE || 'https://agent.teleai.com.cn/superCowork/sapi';
// 实例管理服务跟 sapi 不同前缀，单独一个基址（测试桩可覆盖）
const MANAGER_BASE = (process.env.TELEAI_MANAGER_BASE || 'https://agent.teleai.com.cn').replace(/\/+$/, '');
const WEB_ENTRY = 'https://agent.teleai.com.cn/teleagent';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const LOG_SOURCE = 'TeleAI';
const MIN_INTERVAL_SECONDS = 60;
// 官方实例下发的 connectTimeout（实测 600s）：心跳必须比它更频繁，否则会被判离线
const INSTANCE_HEARTBEAT_WINDOW = 600;

/** 令牌/会话类错误：与「网络抖动」严格区分，前者必须停止重试并提示重新授权 */
class TeleaiAuthError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'TeleaiAuthError';
    this.code = code;
  }
}

function asNumber(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 从多种可能的字段名里取第一个非空值（官方各接口字段命名并不统一） */
function pick(source, keys, fallback = '') {
  if (!source || typeof source !== 'object') return fallback;
  for (const k of keys) {
    const v = source[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return fallback;
}

/** 官方接口的 code 既可能是数字也可能是字符串，统一收敛成字符串比较 */
function normalizeCode(json) {
  if (!json || typeof json !== 'object') return '';
  const raw = json.code !== undefined ? json.code : (json.resultCode !== undefined ? json.resultCode : json.errorCode);
  return raw === undefined || raw === null ? '' : String(raw);
}

/**
 * 令牌形态诊断：只在「官方已判定无效」之后调用，用于把话说清楚，避免用户反复试错。
 * 实测（2026-12 线上）：`<租户码>:eyJ...` 这种「租户码:JWT」**就是** TeleAgent 的官方
 * x-token 格式（JWT 里带 tenant/accountId/source/certType），配合官方安全头可正常鉴权。
 * 因此被拒的原因只剩两类：令牌过期/被登出，或请求没带齐 super agent 安全头。
 */
const TOKEN_HINT = {
  accountJwt: '该令牌形如「租户码:JWT」，格式本身是对的（就是 TeleAgent 的 x-token）。被拒一般是：① 该令牌已过期或已在别处退出登录；② 请求缺少官方安全头。请重新登录 agent.teleai.com.cn/teleagent 后复制新的 x-token。',
  wrongOrigin: '令牌不像 TeleAgent 的 x-token。请在浏览器登录 agent.teleai.com.cn/teleagent 后，从开发者工具 → Application → Cookies → https://agent.teleai.com.cn 复制「x-token」的完整值（形如 `租户码:eyJ...`）。',
  generic: '请重新登录 agent.teleai.com.cn/teleagent，在浏览器开发者工具 → Application/应用 → Cookies → https://agent.teleai.com.cn 中复制 x-token 的值。'
};

function diagnoseTokenShape(token) {
  const raw = String(token || '').trim();
  if (/^[A-Za-z0-9]{4,12}:eyJ[A-Za-z0-9_\-]+\./.test(raw)) return TOKEN_HINT.accountJwt;
  return TOKEN_HINT.wrongOrigin;
}

function isAuthFailure(status, json) {
  if (status === 401 || status === 403) return true;
  const code = normalizeCode(json);
  return code === '4001' || code === '401' || code === '403';
}

class TeleaiClient {
  constructor(account, hooks = {}) {
    this.account = account;
    this.appendLog = hooks.appendLog || (() => {});
    this.sendNotification = hooks.sendNotification || (() => {});
    this.saveConfig = hooks.saveConfig || (() => {});

    this.workerRunning = false;
    this.timer = null;
    this.wsAlive = false;              // 与其它平台对齐：会话存活即视为在线
    this.authFailStreak = 0;
    this.desktopsCache = Array.isArray(account.desktops) ? account.desktops : [];

    const interval = Math.max(MIN_INTERVAL_SECONDS, asNumber(account.keepaliveInterval, 300) || 300);
    this.metrics = {
      status: 'offline',
      keepAliveSeconds: interval,
      cycleCountdown: interval,
      pulseCount: 0,
      lastPulseAt: '',
      lastHeartbeatResult: '',
      online: false,
      desktops: this.desktopsCache
    };
  }

  get accName() {
    return this.account.name || this.account.user || '星辰账号';
  }

  log(message, level = 'info', source = LOG_SOURCE) {
    this.appendLog(source, message, level, this.accName, 'teleai');
  }

  get token() {
    return String(this.account.token || this.account.accessToken || '').trim();
  }

  get webEntry() {
    return WEB_ENTRY;
  }

  /**
   * 设备身份：官方网关按 `x-superagent-device-id` 校验，必须**稳定不变**。
   * 这里由账号 id + 令牌指纹推导，既稳定又不需要额外落盘字段。
   */
  get deviceId() {
    const seed = String(this.account.id || 'teleai') + '|' + this.token.slice(0, 32);
    return 'ta-' + crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32);
  }

  /**
   * 官方「super agent 安全头」三件套。
   * 实测（2026-12 线上）：只带 Cookie 会被判 40101/4001；补上
   * `x-token` + `x-timestamp`(秒级) + `x-nonce` + `x-superagent-device-id` 才 200。
   * 注意时间戳必须是**秒**，传毫秒会报 40103「请检查系统时间」。
   */
  buildHeaders(extra = {}) {
    return {
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': WEB_ENTRY,
      'Origin': 'https://agent.teleai.com.cn',
      'Cookie': `x-token=${this.token}`,
      'x-token': this.token,
      'x-timestamp': String(Math.floor(Date.now() / 1000)),
      'x-nonce': crypto.randomBytes(16).toString('hex'),
      'x-superagent-device-id': this.deviceId,
      'x-client-trace-id': crypto.randomBytes(8).toString('hex'),
      ...extra
    };
  }

  /**
   * 统一请求封装：把「令牌失效」与「网络错误」区分开抛给上层。
   */
  async request(path, options = {}) {
    const { method = 'GET', body, timeout = 15000 } = options;
    if (!this.token) throw new TeleaiAuthError('尚未导入星辰登录令牌', 'no_token');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    try {
      res = await fetch(`${SAPI_BASE}${path}`, {
        method,
        headers: this.buildHeaders(body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        redirect: 'manual'
      });
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`星辰接口请求超时（${timeout}ms）`);
      throw new Error(`星辰接口网络异常: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }

    if (isAuthFailure(res.status, json)) {
      const code = normalizeCode(json);
      const detail = (json && (json.message || json.msg)) || '';
      const explain = {
        '4001': '令牌已被官方判定无效或已过期',
        '40101': '请求缺少官方安全头（安全头逻辑未生效）',
        '40103': '本机时间与官方时间偏差过大，或时间戳单位不是秒',
        '40104': '官方不支持的签名版本',
        '40105': '官方判定请求疑似攻击（nonce/设备指纹未通过）'
      }[code];
      throw new TeleaiAuthError(`${explain || detail || '星辰登录令牌已失效'}${detail && explain ? `（官方原文：${detail}）` : ''}`, code);
    }
    if (res.status >= 400) {
      throw new Error(`星辰接口返回 HTTP ${res.status}${json && json.message ? '：' + json.message : ''}`);
    }
    return json;
  }

  /**
   * 校验令牌并返回账号档案。
   * 官方返回的档案字段在 data 里，也兼容顶层直接返回的情况。
   */
  async fetchProfile() {
    const json = await this.request('/api/v1/user/auth-info');
    const data = (json && (json.data || json.result)) || json || {};
    const profile = typeof data === 'object' ? data : {};
    const out = {
      userId: String(pick(profile, ['userId', 'id', 'uid'], '')),
      userName: String(pick(profile, ['userName', 'nickname', 'nickName', 'name', 'account'], '')),
      mobile: String(pick(profile, ['mobile', 'phone', 'mobilePhone', 'telephone'], '')),
      avatar: String(pick(profile, ['avatar', 'avatarUrl', 'headImg'], '')),
      raw: profile
    };
    // auth-info 只回鉴权类型（authenType/isInternalEmployee），用户 id 在快照里，补一次
    if (!out.userId) {
      try {
        const snap = await this.fetchSnapshot();
        out.userId = String(pick(snap, ['userId', 'accountId', 'uid'], ''));
      } catch (e) {
        if (e instanceof TeleaiAuthError) throw e;
      }
    }
    return out;
  }

  /** 官方运行态快照：云电脑/沙箱的当前状态都从这里取 */
  async fetchSnapshot() {
    const json = await this.request('/api/v1/user-snapshot');
    return (json && (json.data || json.result)) || json || {};
  }

  /**
   * 实例管理服务（真正的云电脑开关机/心跳在这里）。
   * 端点：https://agent.teleai.com.cn/teleagent-manager/v1/instance/*
   * 响应体是 { error:{code,message}, data }，与 sapi 的 { code,message,data } 不同，单独处理。
   */
  async managerRequest(path, options = {}) {
    const { method = 'GET', body, timeout = 20000 } = options;
    if (!this.token) throw new TeleaiAuthError('尚未导入星辰登录令牌', 'no_token');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    try {
      res = await fetch(`${MANAGER_BASE}${path}`, {
        method,
        headers: this.buildHeaders(body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        redirect: 'manual'
      });
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') throw new Error(`星辰实例接口请求超时（${timeout}ms）`);
      throw new Error(`星辰实例接口网络异常: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }

    const errCode = json && json.error && json.error.code !== undefined ? String(json.error.code) : '';
    const errMsg = (json && json.error && json.error.message) || '';

    if (res.status === 401 || res.status === 403 || errCode === '4001') {
      throw new TeleaiAuthError(errCode === '4001' ? '云端登录已失效，请重新导入令牌' : (errMsg || '星辰登录令牌已失效'), errCode || String(res.status));
    }
    if (res.status >= 400) throw new Error(`星辰实例接口返回 HTTP ${res.status}${errMsg ? '：' + errMsg : ''}`);
    if (errCode && errCode !== '0') throw new Error(`星辰实例接口返回错误 ${errCode}${errMsg ? '：' + errMsg : ''}`);
    return json || {};
  }

  /** 云端实例列表（一个账号通常 1 台） */
  async fetchInstances() {
    const json = await this.managerRequest('/teleagent-manager/v1/instance/list');
    const data = json && json.data;
    return Array.isArray(data) ? data : [];
  }

  /** start / heartbeat / refresh / cancel / restart / rebuild 均为此形式 */
  async instanceAction(action, id) {
    const json = await this.managerRequest(`/teleagent-manager/v1/instance/${action}`, { method: 'POST', body: { id } });
    return JSON.parse(JSON.stringify(json || {}));
  }

  /**
   * 连接实例：官方返回一次性的 connectURL / previewURL（pc.ctyun.cn/#/fullview?token=...）。
   * 该 token **一次性且短时效**，打开一次即失效，所以只能用来「打开云电脑」，
   * 不能当成保活凭据反复使用 —— 保活必须走 heartbeat。
   */
  async connectInstance(id) {
    const json = await this.managerRequest('/teleagent-manager/v1/instance/connect', { method: 'POST', body: { id } });
    return (json && json.data) || {};
  }

  /** 是否为「云电脑没真正开机」类的官方报错（ECPC_1000：状态不是运行状态，无法生成连接 token） */
  static isNotRunningError(message) {
    const m = String(message || '');
    return /ECPC_1000|不是运行状态|无法生成连接token|gen connect ticket/i.test(m);
  }

  /**
   * 等实例进入运行态（status=4）。
   * 官方启动是异步的：start → 排队(5) → 启动中(2) → 运行(4)，实测要 60~150 秒，所以只能轮询。
   */
  async waitInstanceRunning(id, { timeoutMs = 110000, pollMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      let inst = null;
      try {
        const list = await this.fetchInstances();
        inst = list.find(it => String(it.id) === String(id)) || null;
      } catch (e) {
        if (e instanceof TeleaiAuthError) throw e;
      }
      if (inst) {
        last = inst;
        const st = Number(inst.status);
        if (TeleaiClient.isRunningStatus(st)) return { running: true, instance: inst };
        // 3 + statusReason 12 = 已回收，只能去官方端重建，轮询也没用
        if (st === 3 && Number(inst.statusReason) === 12) return { running: false, instance: inst, recycled: true };
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
    return { running: false, instance: last };
  }

  /**
   * 打开前的「确保在跑」：休眠就先 start，再等它进入运行态。
   * 星辰实例长时间没有连接会休眠（status=3 / statusReason=10），此时官方 connect 会直接甩
   * ECPC_1000「云电脑状态不是运行状态，无法生成连接token」——所以必须先唤醒再取链接。
   */
  async ensureInstanceRunning(id, opts = {}) {
    let inst = (await this.fetchInstances()).find(it => String(it.id) === String(id));
    if (!inst) throw new Error('该账号下没有可用的云端实例');
    let st = Number(inst.status);
    if (TeleaiClient.isRunningStatus(st)) return { started: false, running: true, instance: inst, status: st, statusText: '运行中' };
    if (st === 3 && Number(inst.statusReason) === 12) {
      return { started: false, running: false, recycled: true, instance: inst, status: 3, statusText: '已回收（需重建）' };
    }
    // 官方 list 偶发返回瞬时旧快照；真要休眠时才动手 start（start 对运行中的实例等于重启，不能误判）
    if (st === 3) {
      await new Promise(r => setTimeout(r, 2000));
      const again = (await this.fetchInstances()).find(it => String(it.id) === String(id));
      if (again) {
        inst = again;
        st = Number(again.status);
        if (TeleaiClient.isRunningStatus(st)) return { started: false, running: true, instance: inst, status: st, statusText: '运行中' };
        if (st === 3 && Number(again.statusReason) === 12) {
          return { started: false, running: false, recycled: true, instance: inst, status: 3, statusText: '已回收（需重建）' };
        }
      }
    }
    let started = false;
    let cur = inst;
    if (st !== 2 && st !== 5) {
      await this.instanceAction('start', id);
      started = true;
      cur = { ...inst, status: 2, statusReason: 0 };
    }
    const waited = await this.waitInstanceRunning(id, opts);
    const finalInst = waited.instance || cur;
    return {
      started,
      running: !!waited.running,
      recycled: !!waited.recycled,
      instance: finalInst,
      status: Number(finalInst.status),
      statusText: TeleaiClient.describeInstanceStatus(finalInst).text
    };
  }

  /** 取一次性连接链接：状态不对时先唤醒再重取，最多重试一次 */
  async openInstance(id, opts = {}) {
    const ensure = await this.ensureInstanceRunning(id, opts);
    if (!ensure.running) {
      return {
        ok: false,
        waking: !ensure.recycled,
        recycled: !!ensure.recycled,
        started: ensure.started,
        instance: ensure.instance,
        status: ensure.status,
        statusText: ensure.statusText,
        message: ensure.recycled
          ? '云端实例已被回收，需要在星辰官方端重建后才能打开'
          : `云电脑当前${ensure.statusText || '未运行'}${ensure.started ? '（已自动发起启动）' : ''}，正在等待它进入运行态`
      };
    }
    try {
      const info = await this.connectInstance(id);
      return { ok: true, info };
    } catch (e) {
      if (!TeleaiClient.isNotRunningError(e.message)) throw e;
      // 极少数情况下刚拿到运行态又立刻休眠，唤醒后重取一次
      const again = await this.ensureInstanceRunning(id, opts);
      if (!again.running) {
        return {
          ok: false,
          waking: true,
          started: again.started,
          instance: again.instance,
          status: again.status,
          statusText: again.statusText,
          message: '云电脑刚被官方判定为非运行状态，已重新发起唤醒'
        };
      }
      const info = await this.connectInstance(id);
      return { ok: true, info };
    }
  }

  /**
   * 兼容层：天翼云的调度/任务链会统一调用 refreshOfficialTasks / resolveTask。
   * 星辰没有那套「官方任务中心」，这里给出明确实现，避免上层报 is not a function。
   */
  async refreshOfficialTasks() {
    this.metrics.officialTasks = [];
    return { ok: false, reason: '星辰AI云电脑无官方任务中心（保活由实例心跳承担）' };
  }

  resolveTask(kind) {
    if (kind === 'keepAlive') {
      const enabled = this.account.features?.keepAlive !== false;
      return { enabled, reason: enabled ? '' : '账号级保活已关闭' };
    }
    return { enabled: false, reason: '星辰AI云电脑无此任务项' };
  }

  isSignTaskDone() {
    return false;
  }

  /** 云电脑列表：官方要求必须带 fromRole，缺省会报 40000 invalid fromRole */
  async fetchDeviceList() {
    try {
      const json = await this.request('/api/v1/mobile/device/list?fromRole=web');
      const data = (json && (json.data || json.result)) || json;
      const list = Array.isArray(data) ? data : (data && (data.list || data.records || data.devices));
      return Array.isArray(list) ? list : [];
    } catch (e) {
      if (e instanceof TeleaiAuthError) throw e;
      return [];
    }
  }

  /** 运行中判定：4 与 100 都是可连接态（实测 status=100 也能正常取到连接票据） */
  static isRunningStatus(st) {
    const n = Number(st);
    return n === 4 || n === 100;
  }

  /** 实例状态码 → 卡片文案（官方枚举：2 启动中 / 3 停止 / 4 或 100 运行 / 5 排队 />100 异常） */
  static describeInstanceStatus(inst = {}) {
    const st = Number(inst.status);
    const reason = Number(inst.statusReason);
    if (st === 4 || st === 100) return { text: '运行中', useStatus: 25 };
    if (st === 2) return { text: '启动中', useStatus: 0 };
    if (st === 5) return { text: '排队中', useStatus: 0 };
    if (st === 3) {
      if (reason === 10) return { text: '已休眠', useStatus: 0 };
      if (reason === 12) return { text: '已回收（需重建）', useStatus: 0 };
      return { text: '已停止', useStatus: 0 };
    }
    if (Number.isInteger(st) && st > 100) return { text: `异常（状态 ${st}）`, useStatus: 0 };
    return { text: '状态未知', useStatus: 0 };
  }

  /** 把官方实例归一成前端卡片能直接消费的桌面结构 */
  normalizeInstance(inst = {}, index = 0) {
    const id = String(inst.id || `teleai-instance-${index + 1}`);
    const st = TeleaiClient.describeInstanceStatus(inst);
    return {
      desktopId: id,
      objId: id,
      desktopName: '星辰AI云电脑',
      desktopCode: id.replace(/-/g, '').slice(0, 12),
      useStatusText: st.text,
      useStatus: st.useStatus,
      flavorName: 'TeleAgent 云端实例',
      cpu: '',
      memory: '',
      os: 'Cloud',
      instanceId: id,
      instanceStatus: Number(inst.status),
      instanceStatusReason: Number(inst.statusReason),
      connectTimeout: Number(inst.connectTimeout) || 600,
      keepaliveEnabled: true,
      taskEnabled: true,
      openUrl: WEB_ENTRY,
      raw: inst
    };
  }

  /** 云端实例列表 → 卡片桌面列表（带差量合并，保留用户单机开关） */
  async refreshDesktops() {
    const instances = await this.fetchInstances();
    const merged = instances
      .filter(it => it && typeof it === 'object')
      .map((it, i) => this.normalizeInstance(it, i));

    if (merged.length > 0) {
      const oldMap = new Map(this.desktopsCache.map(d => [String(d.desktopId || d.objId), d]));
      for (const d of merged) {
        const old = oldMap.get(String(d.desktopId));
        if (!old) continue;
        if (old.keepaliveEnabled !== undefined) d.keepaliveEnabled = old.keepaliveEnabled;
        if (old.taskEnabled !== undefined) d.taskEnabled = old.taskEnabled;
        if (old.keepaliveInterval !== undefined) d.keepaliveInterval = old.keepaliveInterval;
        if (old.lastPulseAt !== undefined) d.lastPulseAt = old.lastPulseAt;
      }
      this.desktopsCache = merged;
      this.account.desktops = merged;
      this.metrics.desktops = merged;
    }
    return this.desktopsCache;
  }


  /** 单机保活视图（与移动云/移动公众卡片同构，前端可直接复用渲染逻辑） */
  describeDesktopKeepAlive(desktop) {
    const enabled = desktop.keepaliveEnabled !== false && this.account.features?.keepAlive !== false;
    const interval = Math.max(MIN_INTERVAL_SECONDS, asNumber(desktop.keepaliveInterval, this.metrics.keepAliveSeconds) || this.metrics.keepAliveSeconds);
    const running = desktop.useStatus === 25 || /运行/.test(desktop.useStatusText || '');
    return {
      powerState: running ? 'on' : 'unknown',
      powerEvidence: '官方快照运行态',
      keepaliveEnabled: enabled,
      intervalSeconds: interval,
      countdown: this.metrics.cycleCountdown,
      lastPulseAt: desktop.lastPulseAt || this.metrics.lastPulseAt || '',
      // 保活发的是官方 instance/heartbeat；实例没起来就如实说清楚，不假装云电脑在跑
      statusText: !enabled ? '已关闭' : (running ? '实例心跳保活中' : '实例心跳保活中（云电脑未运行）'),
      heartbeatApi: '/teleagent-manager/v1/instance/heartbeat'
    };
  }

  /**
   * 单次保活：对每台云端实例发官方 refresh + heartbeat。
   * 官方网页端自己也是靠 `instance/refresh` 来续期实例寿命的（文件操作前都会打一下），
   * 只发 heartbeat 会在 connectTimeout（600s）后仍被判休眠 → 所以两个都发。
   * 遇到「已休眠」先 start 再续期；顺带打一次会话接口维持令牌活跃。
   */
  async pulseOnce(reason = '定时') {
    const startedAt = Date.now();
    try {
      const instances = await this.fetchInstances();
      let beat = 0;
      let renewed = 0;
      const notes = [];

      // 取官方下发的连接超时作为心跳窗口（多实例取最小值）
      const windows = instances.map(i => Number(i.connectTimeout)).filter(n => Number.isFinite(n) && n > 0);
      if (windows.length) this.metrics.instanceHeartbeatWindow = Math.min(...windows);

      for (const inst of instances) {
        const id = String(inst.id || '');
        if (!id) continue;
        const st = Number(inst.status);
        const statusReason = Number(inst.statusReason);

        if (st === 3 && statusReason === 12) {
          notes.push(`${id.slice(0, 8)} 已回收，需在官方端重建`);
          continue;
        }
        if (st === 3) {
          // 官方 list 偶发瞬时旧快照；先复核一次，确认真的休眠才 start（对运行中实例 start = 重启）
          let sure = true;
          try {
            await new Promise(r => setTimeout(r, 1500));
            const recheck = (await this.fetchInstances()).find(it => String(it.id) === id);
            if (recheck && TeleaiClient.isRunningStatus(recheck.status)) sure = false;
          } catch (e) {
            if (e instanceof TeleaiAuthError) throw e;
          }
          if (!sure) continue;
          try {
            await this.instanceAction('start', id);
            notes.push(`${id.slice(0, 8)} 已休眠 → 已发起启动`);
          } catch (e) {
            if (e instanceof TeleaiAuthError) throw e;
            notes.push(`${id.slice(0, 8)} 启动失败：${e.message}`);
          }
        }
        try {
          await this.instanceAction('refresh', id);
          renewed += 1;
        } catch (e) {
          if (e instanceof TeleaiAuthError) throw e;
          notes.push(`${id.slice(0, 8)} 续期失败：${e.message}`);
        }
        try {
          await this.instanceAction('heartbeat', id);
          beat += 1;
        } catch (e) {
          if (e instanceof TeleaiAuthError) throw e;
          notes.push(`${id.slice(0, 8)} 心跳失败：${e.message}`);
        }
      }

      // 全部实例都没心跳成功才算这一轮失败（单台偶发 403/超时不该把整轮打成失败）
      if (instances.length > 0 && beat === 0) {
        throw new Error(notes.length ? notes.join('；') : '实例心跳全部失败');
      }

      // 令牌/会话活性（失败不阻断实例心跳结论）
      try {
        await this.fetchSnapshot();
      } catch (e) {
        if (e instanceof TeleaiAuthError) throw e;
      }

      this.authFailStreak = 0;
      this.wsAlive = true;
      this.metrics.status = 'online';
      this.metrics.online = true;
      this.metrics.pulseCount += 1;
      this.metrics.lastPulseAt = new Date().toISOString();
      this.metrics.lastHeartbeatResult = 'success';
      this.metrics.cycleCountdown = this.metrics.keepAliveSeconds;
      this.metrics.instanceCount = instances.length;
      this.metrics.heartbeatCount = beat;
      this.metrics.refreshCount = renewed;

      if (this.account.stats) {
        this.account.stats.keepAliveStatus = 'online';
        this.account.stats.lastKeepAliveTime = this.metrics.lastPulseAt;
        this.account.stats.lastError = '';
      }

      try {
        await this.refreshDesktops();
      } catch (e) {
        if (e instanceof TeleaiAuthError) throw e;
      }

      const cost = Date.now() - startedAt;
      const detail = notes.length ? ` · ${notes.join('；')}` : '';
      // 【2026-12-09 日志降噪】去掉「#N」——序列号在折叠后与徽章 xN 语义打架；
      // 也去掉「云电脑」重复前缀。保留：触发方式 / 成功台数 / 续期次数 / 耗时，够定位问题。
      this.log(`✅ 保活心跳成功（${reason}）· ${beat}/${instances.length} 台 · 续期 ${renewed} 次 · ${cost}ms${detail}`, 'info', 'KeepAlive');
      if (this.metrics.pulseCount % 20 === 0 && this.saveConfig) {
        try { this.saveConfig(); } catch (e) {}
      }
      return { success: true, instances: instances.length, heartbeat: beat, refreshed: renewed };
    } catch (e) {
      if (e instanceof TeleaiAuthError) {
        this.authFailStreak += 1;
        this.wsAlive = false;
        this.metrics.status = 'offline';
        this.metrics.online = false;
        this.metrics.lastHeartbeatResult = 'auth_failed';
        this.log(`⚠️ 星辰未接受当前令牌（${e.message}），会话保活暂停。${diagnoseTokenShape(this.token)}`, 'error', 'KeepAlive');

        if (!this.account.sessionExpired) {
          this.account.sessionExpired = true;
          if (this.account.stats) this.account.stats.lastError = '登录令牌已失效';
          if (this.saveConfig) { try { this.saveConfig(); } catch (err) {} }
          this.sendNotification(
            this.account,
            `⚠️ 星辰AI云电脑令牌失效 - ${this.accName}`,
            `账号【${this.accName}】的星辰登录令牌已失效，会话保活已停止。请重新登录 https://agent.teleai.com.cn/teleagent 后，把新的 x-token 导入控制台。`,
            { account: this.accName, task: '凭据维护', status: '会话失效' }
          );
        }
        this.stopKeepAliveWorker();
        return { success: false, authFailed: true, error: e.message };
      }

      this.metrics.lastHeartbeatResult = 'network_error';
      this.metrics.cycleCountdown = this.metrics.keepAliveSeconds;
      this.log(`会话保活脉冲失败：${e.message}（下个周期自动重试）`, 'warning', 'KeepAlive');
      return { success: false, error: e.message };
    }
  }

  startKeepAliveWorker() {
    if (this.workerRunning) return;
    if (this.account.features?.keepAlive === false) {
      this.log('全局保活开关为关闭状态，未启动会话保活守护。', 'info', 'KeepAlive');
      return;
    }
    this.workerRunning = true;
    const wanted = Math.max(MIN_INTERVAL_SECONDS, asNumber(this.account.keepaliveInterval, 300) || 300);
    // 官方实例 list 里的 connectTimeout（实测 600s）就是心跳窗口，超过它心跳会被判超时
    const cap = Math.min(INSTANCE_HEARTBEAT_WINDOW, Math.max(MIN_INTERVAL_SECONDS, this.metrics.instanceHeartbeatWindow || INSTANCE_HEARTBEAT_WINDOW));
    this.metrics.keepAliveSeconds = Math.min(wanted, cap);
    if (wanted > cap) {
      this.log(`⚠️ 设定周期 ${wanted}s 超过官方心跳窗口 ${cap}s，已按 ${cap}s 执行，避免实例被判离线`, 'warning', 'KeepAlive');
    }
    this.metrics.cycleCountdown = this.metrics.keepAliveSeconds;
    this.log(`🚀 星辰云电脑保活守护已启动（周期 ${this.metrics.keepAliveSeconds} 秒 · 官方 instance/heartbeat）`, 'success', 'KeepAlive');

    const tick = async () => {
      if (!this.workerRunning) return;
      // 【2026-12-09】倒计时独立于本轮心跳常驻（此前在 tick 内开关，等待期数字不动）
      if (!this.countdownTimer) {
        this.countdownTimer = setInterval(() => {
          if (!this.workerRunning) return;
          this.metrics.cycleCountdown = Math.max(0, this.metrics.cycleCountdown - 1);
        }, 1000);
      }
      try {
        await this.pulseOnce('定时');
      } catch (e) {
        // pulseOnce 内部已兜底，这里再兜一层，绝不允许异常打断看护循环
        this.log(`保活循环异常（不影响下个周期）：${e.message}`, 'warning', 'KeepAlive');
      } finally {
        // 无论成功、失败还是异常，都必须排下一轮，否则看护会静默停摆
        if (this.workerRunning) {
          if (this.metrics.cycleCountdown <= 0) this.metrics.cycleCountdown = this.metrics.keepAliveSeconds;
          this.timer = setTimeout(tick, this.metrics.keepAliveSeconds * 1000);
          if (this.timer.unref) this.timer.unref();
        }
      }
    };
    // 启动即刻打一次，确保「添加后立即在线」而不是等一个周期
    tick();
  }

  stopKeepAliveWorker() {
    this.workerRunning = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.countdownTimer) { clearInterval(this.countdownTimer); this.countdownTimer = null; }
    this.wsAlive = false;
    this.metrics.status = 'offline';
    this.metrics.online = false;
  }
}

module.exports = { TeleaiClient, TeleaiAuthError, LOG_SOURCE, WEB_ENTRY, SAPI_BASE, diagnoseTokenShape, TOKEN_HINT };
