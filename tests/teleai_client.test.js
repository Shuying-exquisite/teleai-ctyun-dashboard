#!/usr/bin/env node
'use strict';

/**
 * app/teleai/teleai_client.js 行为测试（零网络：全部走 fetch 桩）
 * 覆盖：
 *   1. 令牌档案解析（字段命名不统一时的兜底）
 *   2. 快照 + 移动端设备 → 云电脑列表归一 / 去重 / 保留用户单机设置
 *   3. 平台无设备台账时退化为「账号级会话节点」而不是凭空编造硬件规格
 *   4. 会话心跳成功：计数、在线口径、stats 落账
 *   5. 心跳遇 401/4001：判定令牌失效 → 停止守护 + 只通知一次（不反复轰炸）
 *   6. 守护循环启动即打一次，stop 后不再自增
 */

const assert = require('assert');
const path = require('path');
const { TeleaiClient } = require(path.resolve(__dirname, '..', 'app', 'teleai', 'teleai_client.js'));

let pass = 0, fail = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass++; console.log('  ok    ' + name); })
    .catch((e) => { fail++; console.log('  FAIL  ' + name + '\n        ' + (e && e.message)); });
}

/** 构造一个按 URL 片段路由的 fetch 桩 */
function stubFetch(handler) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    const out = await handler(String(url), opts);
    const body = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
    return {
      status: out.status || 200,
      headers: new Map(),
      text: async () => body
    };
  };
  return calls;
}

function makeClient(extra = {}) {
  const logs = [];
  const notifications = [];
  const acc = {
    id: 'ta_test',
    platform: 'teleai',
    name: '测试星辰账号',
    user: 'u_1',
    token: 'x'.repeat(64),
    keepaliveInterval: 60,
    features: { keepAlive: true },
    stats: { keepAliveStatus: 'offline', lastKeepAliveTime: '', lastError: '' },
    ...extra
  };
  const client = new TeleaiClient(acc, {
    appendLog: (src, msg, level, name, platform) => logs.push({ src, msg, level, name, platform }),
    sendNotification: (account, title, body, meta) => notifications.push({ title, body, meta }),
    saveConfig: () => {}
  });
  return { client, acc, logs, notifications };
}

(async () => {
  console.log('\n[星辰AI云电脑 · TeleaiClient]\n');

  await test('令牌档案：能从 data / result / 顶层三种结构里取到账号信息', async () => {
    for (const payload of [
      { code: '0', data: { userId: 'u1', userName: '张三', mobile: '138****0000' } },
      { code: 0, result: { userId: 'u1', userName: '张三', mobile: '138****0000' } },
      { userId: 'u1', userName: '张三', mobile: '138****0000' }
    ]) {
      stubFetch(() => ({ body: payload }));
      const { client } = makeClient();
      const p = await client.fetchProfile();
      assert.strictEqual(p.userId, 'u1');
      assert.strictEqual(p.userName, '张三');
    }
  });

  await test('鉴权头：Cookie + x-token + 秒级时间戳 + nonce + 稳定设备指纹齐备', async () => {
    const calls = stubFetch(() => ({ body: { code: 0, data: { userId: 'u1' } } }));
    const { client } = makeClient();
    await client.fetchProfile();
    const h = calls[0].opts.headers;
    assert.ok(String(h.Cookie).startsWith('x-token='), '必须带 Cookie x-token');
    assert.ok(h['x-token'], '必须带 x-token 请求头');
    assert.ok(/^\d{10}$/.test(String(h['x-timestamp'])), '时间戳必须是秒级（10 位）');
    assert.ok(String(h['x-nonce']).length >= 16, '必须带 nonce');
    assert.ok(h['x-superagent-device-id'], '必须带设备指纹');
    // 设备指纹必须稳定：同一账号两次请求不得变化，否则官方会判为可疑设备
    await client.fetchProfile();
    assert.strictEqual(calls[1].opts.headers['x-superagent-device-id'], h['x-superagent-device-id'], '设备指纹必须稳定');
    assert.notStrictEqual(calls[1].opts.headers['x-nonce'], h['x-nonce'], 'nonce 必须每次不同');
  });

  await test('云电脑列表：来自官方 instance/list，状态如实映射', async () => {
    stubFetch((url) => {
      if (url.includes('/teleagent-manager/v1/instance/list')) {
        return { body: { error: { code: 0 }, data: [
          { id: 'inst-running', status: 4, statusReason: 0, connectTimeout: 600 },
          { id: 'inst-hiber', status: 3, statusReason: 10 },
          { id: 'inst-queued', status: 5 }
        ] } };
      }
      return { body: { error: { code: 0 }, data: {} } };
    });
    const { client } = makeClient();
    const list = await client.refreshDesktops();
    assert.strictEqual(list.length, 3);
    assert.strictEqual(list[0].useStatus, 25, 'status=4 必须判定为运行中');
    assert.strictEqual(list[0].useStatusText, '运行中');
    assert.strictEqual(list[1].useStatusText, '已休眠', 'statusReason=10 必须如实标为休眠');
    assert.strictEqual(list[1].useStatus, 0);
    assert.strictEqual(list[2].useStatusText, '排队中');
    assert.strictEqual(list[0].cpu, '', '不得编造 CPU 规格');
  });

  await test('无实例时返回空列表，不伪造节点', async () => {
    stubFetch(() => ({ body: { error: { code: 0 }, data: [] } }));
    const { client } = makeClient();
    const list = await client.refreshDesktops();
    assert.strictEqual(list.length, 0);
  });

  await test('刷新后保留用户在单机上做过的开关/独立周期', async () => {
    stubFetch(() => ({ body: { error: { code: 0 }, data: [{ id: 'inst-9', status: 4 }] } }));
    const { client, acc } = makeClient({
      desktops: [{ desktopId: 'inst-9', desktopName: '星辰AI云电脑', keepaliveEnabled: false, keepaliveInterval: 900, lastPulseAt: '2026-12-01T00:00:00Z' }]
    });
    const list = await client.refreshDesktops();
    assert.strictEqual(list[0].keepaliveEnabled, false);
    assert.strictEqual(list[0].keepaliveInterval, 900);
    assert.strictEqual(list[0].lastPulseAt, '2026-12-01T00:00:00Z');
    assert.strictEqual(acc.desktops[0].keepaliveInterval, 900, '必须回写账号，供落盘');
  });

  await test('保活走官方 instance/heartbeat；休眠实例先 start 再 heartbeat', async () => {
    const hits = [];
    stubFetch((url) => {
      hits.push(url);
      if (url.includes('/instance/list')) {
        return { body: { error: { code: 0 }, data: [
          { id: 'inst-run', status: 4 },
          { id: 'inst-sleep', status: 3, statusReason: 10 }
        ] } };
      }
      if (url.includes('/instance/heartbeat')) return { body: { error: { code: 0 } } };
      if (url.includes('/instance/start')) return { body: { error: { code: 0 }, data: { id: 'inst-sleep', status: 2 } } };
      return { body: { code: 0, data: {} } };
    });
    const { client, acc, logs } = makeClient();
    const out = await client.pulseOnce('定时');
    assert.strictEqual(out.success, true);
    assert.strictEqual(out.heartbeat, 2, '两台实例都要发心跳');
    assert.strictEqual(hits.filter(u => u.includes('/instance/start')).length, 1, '休眠实例必须先启动');
    assert.strictEqual(client.metrics.pulseCount, 1);
    assert.strictEqual(client.metrics.online, true);
    assert.strictEqual(client.wsAlive, true);
    assert.strictEqual(acc.stats.keepAliveStatus, 'online');
    assert.ok(acc.stats.lastKeepAliveTime, '必须记录最近保活时间');
    const beat = logs.find(l => l.src === 'KeepAlive');
    assert.ok(beat && beat.platform === 'teleai', '心跳日志必须归属 teleai 平台流');
    assert.ok(/2\/2 台/.test(beat.msg), '日志要如实报实例数');
  });

  await test('401/4001：判定令牌失效 → 停止守护 + 只通知一次', async () => {
    stubFetch(() => ({ status: 401, body: { code: '4001', message: '当前令牌是否存在' } }));
    const { client, acc, notifications } = makeClient();
    client.workerRunning = true;
    const out = await client.pulseOnce('定时');
    assert.strictEqual(out.success, false);
    assert.strictEqual(out.authFailed, true);
    assert.strictEqual(acc.sessionExpired, true);
    assert.strictEqual(client.workerRunning, false, '令牌失效必须停止守护，禁止无意义重试');
    assert.strictEqual(notifications.length, 1);

    const out2 = await client.pulseOnce('定时');
    assert.strictEqual(out2.authFailed, true);
    assert.strictEqual(notifications.length, 1, '同一失效不得重复通知');
  });

  await test('网络错误不可误判为令牌失效', async () => {
    stubFetch(() => { throw new Error('socket hang up'); });
    const { client, acc, notifications } = makeClient();
    const out = await client.pulseOnce('定时');
    assert.strictEqual(out.success, false);
    assert.strictEqual(out.authFailed, undefined);
    assert.notStrictEqual(acc.sessionExpired, true, '网络抖动不得标记会话失效');
    assert.strictEqual(notifications.length, 0);
    assert.strictEqual(client.metrics.lastHeartbeatResult, 'network_error');
  });

  await test('守护循环：启动即打一次心跳，stop 后不再自增', async () => {
    stubFetch(() => ({ body: { data: { phase: 'idle' } } }));
    const { client } = makeClient();
    client.startKeepAliveWorker();
    await new Promise(r => setTimeout(r, 250));
    assert.strictEqual(client.metrics.pulseCount, 1, '启动应立刻打一次心跳（不等一个周期）');
    client.stopKeepAliveWorker();
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual(client.metrics.pulseCount, 1, '停止后不得继续心跳');
    assert.strictEqual(client.metrics.online, false);
  });

  await test('全局保活关闭时不得启动守护', async () => {
    stubFetch(() => ({ body: { data: {} } }));
    const { client } = makeClient({ features: { keepAlive: false } });
    client.startKeepAliveWorker();
    await new Promise(r => setTimeout(r, 120));
    assert.strictEqual(client.workerRunning, false);
    assert.strictEqual(client.metrics.pulseCount, 0);
  });

  await test('打不开的真实成因：实例休眠时先 start 唤醒，等运行后再取一次性链接', async () => {
    const hits = [];
    let listCalls = 0;
    stubFetch((url) => {
      hits.push(url);
      if (url.includes('/instance/list')) {
        listCalls += 1;
        // 前两次报休眠（服务端会复核一次快照），随后进入启动中，再之后为运行中
        const status = listCalls <= 2 ? 3 : (listCalls === 3 ? 2 : 4);
        const reason = listCalls <= 2 ? 10 : 0;
        return { body: { error: { code: 0 }, data: [{ id: 'inst-A', status, statusReason: reason, connectTimeout: 600 }] } };
      }
      if (url.includes('/instance/start')) return { body: { error: { code: 0 }, data: { id: 'inst-A', status: 2 } } };
      if (url.includes('/instance/connect')) return { body: { error: { code: 0 }, data: { connectURL: 'https://pc.ctyun.cn/#/fullview?token=T', previewURL: 'p' } } };
      return { body: { error: { code: 0 } } };
    });
    const { client } = makeClient();
    const out = await client.openInstance('inst-A', { timeoutMs: 2000, pollMs: 5 });
    assert.strictEqual(out.ok, true, '唤醒后必须能拿到链接');
    assert.strictEqual(out.info.connectURL, 'https://pc.ctyun.cn/#/fullview?token=T');
    const iStart = hits.findIndex(u => u.includes('/instance/start'));
    const iConnect = hits.findIndex(u => u.includes('/instance/connect'));
    assert.ok(iStart >= 0, '休眠实例必须先 start');
    assert.ok(iConnect > iStart, '必须先唤醒再 connect（否则官方甩 ECPC_1000）');
  });

  await test('唤不醒时如实报错、不伪造链接', async () => {
    const hits = [];
    stubFetch((url) => {
      hits.push(url);
      if (url.includes('/instance/list')) {
        return { body: { error: { code: 0 }, data: [{ id: 'inst-B', status: 3, statusReason: 10 }] } };
      }
      if (url.includes('/instance/connect')) return { body: { error: { code: 0 }, data: { connectURL: 'should-not-happen' } } };
      return { body: { error: { code: 0 } } };
    });
    const { client } = makeClient();
    const out = await client.openInstance('inst-B', { timeoutMs: 120, pollMs: 20 });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.waking, true, '应告知前端「正在唤醒」而不是报成鉴权/网络错误');
    assert.ok(/休眠/.test(out.message), '文案必须点明休眠');
    assert.ok(!hits.some(u => u.includes('/instance/connect')), '没起来就不许去要链接');
  });

  await test('已回收（statusReason=12）不得反复 start，直接说明需重建', async () => {
    const hits = [];
    stubFetch((url) => {
      hits.push(url);
      if (url.includes('/instance/list')) {
        return { body: { error: { code: 0 }, data: [{ id: 'inst-C', status: 3, statusReason: 12 }] } };
      }
      return { body: { error: { code: 0 } } };
    });
    const { client } = makeClient();
    const out = await client.openInstance('inst-C', { timeoutMs: 100, pollMs: 20 });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.recycled, true);
    assert.ok(!hits.some(u => u.includes('/instance/start')), '已回收的实例 start 没有意义，不该盲试');
  });

  await test('status=100 属于可连接运行态：不得再去 start（start 等于重启）', async () => {
    const hits = [];
    stubFetch((url) => {
      hits.push(url);
      if (url.includes('/instance/list')) {
        return { body: { error: { code: 0 }, data: [{ id: 'inst-D', status: 100, statusReason: 0 }] } };
      }
      if (url.includes('/instance/connect')) return { body: { error: { code: 0 }, data: { connectURL: 'https://pc.ctyun.cn/#/fullview?token=T2' } } };
      return { body: { error: { code: 0 } } };
    });
    const { client } = makeClient();
    const out = await client.openInstance('inst-D', { timeoutMs: 500, pollMs: 20 });
    assert.strictEqual(out.ok, true);
    assert.ok(!hits.some(u => u.includes('/instance/start')), '运行中（100）不允许再 start');
  });

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`);
  process.exit(fail === 0 ? 0 : 1);
})();

