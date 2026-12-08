'use strict';
/**
 * 端到端联调用的「星辰 SAPI」本地桩服务（仅测试用，不入生产路径）。
 * 用途：把控制台的 TELEAI_SAPI_BASE 指向本桩，验证 添加账号 → 列表序列化 → 心跳 → 开关 全链路。
 */
const http = require('http');

const PORT = parseInt(process.env.MOCK_PORT || '18571', 10);
let snapshotHits = 0;

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const auth = req.headers.cookie || '';
  const authorized = /x-token=good-token/.test(auth);

  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (!authorized) {
    return send(401, { code: '4001', message: '当前令牌是否存在', data: 'https://www.teleai.com.cn/master-auth' });
  }

  if (url === '/api/v1/user/auth-info') {
    return send(200, { code: '0', data: { userId: 'u_ta_1', userName: '星辰用户', mobile: '13800001111' } });
  }
  if (url === '/api/v1/user-snapshot') {
    snapshotHits++;
    return send(200, {
      code: '0',
      data: {
        phase: 'running',
        desktopList: [
          { instanceId: 'TA-PC-1', deviceName: '星辰节点-北京', status: 'running', cpu: '4核', memory: '8G' }
        ]
      }
    });
  }
  if (url === '/api/v1/mobile/device/list') {
    return send(200, { code: '0', data: { list: [] } });
  }
  if (url === '/mock/stats') {
    return send(200, { snapshotHits });
  }
  return send(404, { code: '404', message: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => console.log(`mock teleai sapi on ${PORT}`));