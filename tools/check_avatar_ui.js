'use strict';
// 头像设置 UI 自检：不需要登录，直接调用页面已定义的 applyAvatar / 预览函数验证渲染与兜底。
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9337;
const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=' + path.join(__dirname, 'edge-profile-avatar'), 'about:blank'], { stdio: 'ignore' });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
    let d = ''; res.on('data', c => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  let tabs = null;
  for (let i = 0; i < 40; i++) { try { tabs = await getJson('/json/list'); break; } catch (e) { await sleep(250); } }
  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  const send = (m, p) => new Promise(r => { const mid = ++id; pending.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p })); });
  const errors = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') errors.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('CONSOLE: ' + m.params.args.map(a => a.value || a.description || '').join(' '));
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
  await sleep(4000);

  // 1) 结构是否齐全
  console.log('结构:', await evalJs(`JSON.stringify({
    card: !!document.querySelector('.avatar-card'),
    title: document.querySelector('.avatar-card-title')?.innerText,
    presets: document.querySelectorAll('#avatar-presets-container .avatar-preset-btn').length,
    textBoxRemoved: !document.getElementById('custom-user-avatar'),
    urlBox: !!document.getElementById('custom-user-avatar-url'),
    testBtn: !!document.querySelector('.avatar-url-row .btn'),
    hint: document.getElementById('avatar-url-hint')?.innerText,
    saveBtn: [...document.querySelectorAll('.avatar-card-actions .btn')].map(b=>b.innerText.trim())
  })`));

  // 2) 文字头像渲染
  console.log('文字头像:', await evalJs(`(() => {
    const el = document.getElementById('current-avatar-preview');
    applyAvatar(el, '🌟', 'A');
    return JSON.stringify({ text: el.innerText, hasImg: !!el.querySelector('img'), cls: el.className });
  })()`));

  // 3) 合法图片链接渲染
  console.log('图片头像:', await evalJs(`(() => {
    const el = document.getElementById('current-avatar-preview');
    applyAvatar(el, 'img:https://www.baidu.com/img/flexible/logo/pc/result.png', 'A');
    return JSON.stringify({ hasImg: !!el.querySelector('img'), cls: el.className, src: el.querySelector('img')?.getAttribute('src')?.slice(0,60) });
  })()`));

  // 4) 非法链接不应生成 img（防注入）
  console.log('非法链接:', await evalJs(`(() => {
    const el = document.getElementById('current-avatar-preview');
    applyAvatar(el, 'img:javascript:alert(1)', 'A');
    const a = { hasImg: !!el.querySelector('img'), text: el.innerText };
    applyAvatar(el, 'img:https://x.com/a.png" onerror="alert(1)', 'A');
    const b = { hasImg: !!el.querySelector('img'), text: el.innerText };
    return JSON.stringify({ jsScheme: a, attrBreak: b });
  })()`));

  // 5) 图片加载失败兜底回文字
  await evalJs(`(() => {
    const el = document.getElementById('current-avatar-preview');
    applyAvatar(el, 'img:https://127.0.0.1:9/not-exist.png', 'AB');
  })()`);
  await sleep(1500);
  console.log('失败兜底:', await evalJs(`(() => {
    const el = document.getElementById('current-avatar-preview');
    return JSON.stringify({ text: el.innerText, hasImg: !!el.querySelector('img'), cls: el.className });
  })()`));

  // 6) 选择 Emoji / 链接互斥 + 选中态
  console.log('选择联动:', await evalJs(`(() => {
    const u = document.getElementById('custom-user-avatar-url');
    selectPresetAvatar('🐼');
    const s1 = { draft: currentAvatarDraft(), active: document.querySelector('.avatar-preset-btn.active')?.textContent.trim(), url: u.value, preview: document.getElementById('current-avatar-preview').innerText };
    u.value = 'https://www.baidu.com/img/flexible/logo/pc/result.png'; onAvatarUrlInput(u.value);
    const s2 = { draft: currentAvatarDraft().slice(0, 12), active: document.querySelector('.avatar-preset-btn.active')?.textContent.trim() || null, hasImg: !!document.querySelector('#current-avatar-preview img') };
    selectPresetAvatar('🤖');
    const s3 = { draft: currentAvatarDraft(), active: document.querySelector('.avatar-preset-btn.active')?.textContent.trim(), url: u.value, preview: document.getElementById('current-avatar-preview').innerText };
    clearAvatarSelection();
    const s4 = { draft: currentAvatarDraft(), active: document.querySelector('.avatar-preset-btn.active')?.textContent.trim() || null, hint: document.getElementById('avatar-url-hint').innerText };
    return JSON.stringify({ s1, s2, s3, s4 });
  })()`));

  // 7) 非法链接提示
  console.log('非法提示:', await evalJs(`(() => {
    onAvatarUrlInput('baidu.com/a.png');
    return document.getElementById('avatar-url-hint').innerText + ' | ' + document.getElementById('avatar-url-hint').className;
  })()`));

  // 8) 头像库：数量 / 点选 / 高亮 / 相对路径渲染
  console.log('头像库:', await evalJs(`(async () => {
    const items = [...document.querySelectorAll('#avatar-lib .avatar-lib-item')];
    const loaded = await Promise.all(items.map(it => new Promise(res => {
      const img = it.querySelector('img');
      if (img.complete) return res(img.naturalWidth > 0);
      img.onload = () => res(true); img.onerror = () => res(false);
      setTimeout(() => res(false), 3000);
    })));
    selectLibraryAvatar('/static/avatars/4.jpg');
    const el = document.getElementById('current-avatar-preview');
    await new Promise(r => setTimeout(r, 600));
    return JSON.stringify({
      count: items.length,
      allLoaded: loaded.filter(Boolean).length,
      draft: currentAvatarDraft(),
      activeLib: document.querySelector('#avatar-lib .avatar-lib-item.active')?.dataset.avatarUrl || null,
      urlBox: document.getElementById('custom-user-avatar-url').value,
      previewHasImg: !!el.querySelector('img'),
      hint: document.getElementById('avatar-url-hint').innerText
    });
  })()`));

  // 10) 本地上传：模拟选文件 → 裁剪 → dataURL → 校验正则
  console.log('本地上传:', await evalJs(`(async () => {
    const resp = await fetch('/static/avatars/2.jpg');
    const blob = await resp.blob();
    const file = new File([blob], '2.jpg', { type: 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('avatar-file-input');
    input.files = dt.files;
    await onAvatarFileSelected(input);
    await new Promise(r => setTimeout(r, 600));
    const dataUrl = pendingUploadedAvatar;
    const el = document.getElementById('current-avatar-preview');
    return JSON.stringify({
      hasUploadBtn: !!document.getElementById('btn-avatar-upload'),
      dataUrlPrefix: dataUrl.slice(0, 30),
      dataUrlKB: Math.round(dataUrl.length / 1024),
      dataUrlValid: /^data:image\\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl),
      draftIsImg: currentAvatarDraft().startsWith('img:data:image/'),
      previewHasImg: !!el.querySelector('img'),
      previewSrcIsData: (el.querySelector('img')?.getAttribute('src') || '').startsWith('data:image/'),
      uploadBtnActive: document.getElementById('btn-avatar-upload').classList.contains('active'),
      urlBoxCleared: document.getElementById('custom-user-avatar-url').value === '',
      hint: document.getElementById('avatar-url-hint').innerText
    });
  })()`));

  // 11) 上传结果能否通过后端同款正则 + 长度卡口
  console.log('后端口径:', await evalJs(`(() => {
    const url = pendingUploadedAvatar;
    const isData = /^data:image\\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(url);
    return JSON.stringify({ isData, len: url.length, underLimit: url.length <= 200000, total: ('img:' + url).length <= 200000 });
  })()`));

  // 12) GitHub 页面链接自动转加速直链
  console.log('GitHub 链接转换:', await evalJs(`(() => {
    const a = normalizeAvatarUrl('https://github.com/Shuying-exquisite/streamlit-app/blob/main/%E5%A4%B4%E5%83%8F%E5%BA%93%E6%8E%A5%E5%8F%A3/image/1.jpg');
    const b = normalizeAvatarUrl('https://raw.githubusercontent.com/a/b/main/c/1.jpg');
    const c = normalizeAvatarUrl('https://example.com/x.png');
    return JSON.stringify({ blob: a, raw: b, normal: c });
  })()`));

  console.log('JS 错误数:', errors.length, errors.slice(0, 4));
  ws.close(); child.kill(); process.exit(0);
})().catch(e => { console.error('脚本异常:', e.message); child.kill(); process.exit(1); });
