'use strict';

/**
 * 本面板只保留「星辰AI云电脑」（TeleAI / TeleAgent）一个平台。
 *
 * 星辰的保活机制是「官方实例心跳 + 续期」，由 TeleaiClient 自己的看护循环承担
 * （每账号一个 worker，按 connectTimeout 封顶的周期打 instance/refresh + heartbeat）。
 * 这里不再有第二套心跳，也不再有签到 / AI 对话 / 挂机这类天翼云任务中心的东西。
 *
 * 调度器只做两件事：
 *   1. 启动时把各账号的保活看护收敛到「该开就开、该停就停」；
 *   2. 定时巡检一遍，防止看护循环因为异常退出而静默停摆。
 */

class TaskScheduler {
  constructor({ getAccounts, getSettings, getClient, appendLog, sendNotification, saveConfig }) {
    this.getAccounts = getAccounts || (() => []);
    this.getSettings = getSettings || (() => ({}));
    this.getClient = getClient || (() => null);
    this.appendLog = appendLog || (() => {});
    this.sendNotification = sendNotification || (() => {});
    this.saveConfig = saveConfig || (() => {});
    this.timer = null;
    this.running = false;
    this.lastRunAt = '';
  }

  /** 巡检周期：跟随账号最短保活周期，限制在 60~300 秒（保活本身由各账号 worker 负责） */
  getTickSeconds() {
    const accounts = this.getAccounts() || [];
    const intervals = accounts
      .map(a => parseInt(a.keepaliveInterval) || 300)
      .filter(n => Number.isFinite(n) && n > 0);
    const min = intervals.length ? Math.min(...intervals) : 300;
    return Math.max(60, Math.min(min, 300));
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.appendLog('Scheduler', '星辰AI云电脑巡检调度已启动（只收敛实例保活看护，不下发任务）', 'info', '', 'teleai');
    setTimeout(() => { this.heartbeatTick().catch(() => {}); }, 1000);
    this.scheduleNextRun();
  }

  scheduleNextRun() {
    if (this.timer) clearTimeout(this.timer);
    const seconds = this.getTickSeconds();
    this.timer = setTimeout(async () => {
      try {
        await this.heartbeatTick();
      } finally {
        if (this.running) this.scheduleNextRun();
      }
    }, seconds * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /** 启动补跑：星辰没有"漏了就补"的任务，只需要把保活看护拉起来 */
  async checkStartupCatchup() {
    await this.heartbeatTick('startup_catchup');
  }

  /** 巡检：确保每个该保活的账号都有看护循环在跑，没有就拉起 */
  async heartbeatTick(reason = 'tick') {
    const accounts = this.getAccounts() || [];
    let started = 0;
    for (const acc of accounts) {
      if (!acc || acc.platform !== 'teleai') continue;
      const enabled = acc.enabled !== false && acc.features?.keepAlive !== false;
      try {
        const client = this.getClient(acc);
        if (!client) continue;
        if (!enabled) {
          if (client.workerRunning) {
            client.stopKeepAliveWorker();
            this.appendLog('Scheduler', `[${acc.name || acc.user}] 账号级保活已关闭，停止看护循环`, 'info', acc.name, 'teleai');
          }
          continue;
        }
        if (!client.workerRunning) {
          client.startKeepAliveWorker();
          started += 1;
          this.appendLog('Scheduler', `[${acc.name || acc.user}] 保活看护未在运行，已自动拉起`, 'warning', acc.name, 'teleai');
        }
      } catch (e) {
        this.appendLog('Scheduler', `[${acc.name || acc.user}] 保活看护巡检异常: ${e.message}`, 'error', acc.name, 'teleai');
      }
    }
    this.lastRunAt = new Date().toISOString();
    if (reason === 'manual_trigger') {
      this.appendLog('Scheduler', `手动触发巡检完成：${accounts.length} 个账号，其中 ${started} 个看护被拉起`, 'info', '', 'teleai');
    }
    return { accounts: accounts.length, started };
  }

  /** 兼容旧接口：手动触发一次全量巡检 */
  async runAllAccounts(reason = 'scheduled') {
    return this.heartbeatTick(reason === 'manual_trigger' ? 'manual_trigger' : 'tick');
  }

  /** 兼容旧接口：星辰没有子定时规则 */
  hasActiveSubCronRules() { return false; }
  getSubCronMap() { return new Map(); }
  getExcludedTasksInfo() { return []; }
  getTargetTimes() { return []; }
}

module.exports = { TaskScheduler };
