'use strict';
/**
 * Electron 主进程入口
 */
const { app, BrowserWindow, ipcMain, shell, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const { Store } = require('./store');
const { fetchFeed, resolveFeedUrl } = require('./fetcher');
const { extractFullContent } = require('./extractor');
const { createScheduler } = require('./scheduler');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  console.log('[app] 检测到已有实例在运行，本次启动退出');
  app.quit();
}

// 阅读器不需要 GPU 加速：禁用硬件加速并跳过 GPU 进程，
// 规避部分显卡驱动 / 远程桌面环境的渲染崩溃（纯文本界面无性能感知）
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('in-process-gpu');

// 安装版：把用户数据（数据库等）放进安装目录的 data 文件夹，随安装盘走；
// 目录不可写（例如装进了受保护的系统目录）时自动回退到系统默认的 %APPDATA%
if (app.isPackaged) {
  try {
    const portableData = path.join(path.dirname(app.getPath('exe')), 'data');
    fs.mkdirSync(portableData, { recursive: true });
    fs.accessSync(portableData, fs.constants.W_OK);
    app.setPath('userData', portableData);
  } catch { /* 回退到默认位置 */ }
}

let win = null;
let store = null;
let scheduler = null;

function createWindow() {
  const isTest = process.argv.includes('--content') || process.env.E2E_CONTENT === '1';
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#f4f1e9',
    autoHideMenuBar: true,
    show: !isTest, // 内容测试用离屏渲染，帧可靠
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      offscreen: isTest,
      backgroundThrottling: !isTest, // 测试模式下隐藏窗口不被节流
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // 内容格式完整性测试：E2E_CONTENT=1 —— 在真实渲染器里跑白名单清洗断言并截图
  if (process.argv.includes('--content') || process.env.E2E_CONTENT === '1') {
    const fs = require('fs');
    const outDir = process.env.SHOT_DIR || path.join(app.getPath('userData'), 'shots');
    fs.mkdirSync(outDir, { recursive: true });
    const raw = fs.readFileSync(path.join(__dirname, 'test-content.html'), 'utf8');
    win.webContents.once('did-finish-load', async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      try {
        const report = await win.webContents.executeJavaScript(`
          (() => {
            const raw = ${JSON.stringify(raw)};
            const clean = sanitizeHtml(raw);
            const doc = new DOMParser().parseFromString(clean, 'text/html');
            const has = (sel) => !!doc.querySelector(sel);
            renderArticle({ id: 1, feedTitle: '演示源', published_at: new Date().toISOString(),
              title: '排版要素全覆盖', content_html: raw, read: 0, starred: 0, link: '', full_state: 0 });
            return [
              ['script 已移除', !doc.querySelector('script')],
              ['iframe 已移除', !doc.querySelector('iframe')],
              ['onclick 已移除', !doc.querySelector('[onclick]')],
              ['javascript: 链接已移除', !doc.querySelector('a[href^="javascript"]')],
              ['https 图片保留', has('img[src^="https://picsum.photos"]')],
              ['无 src 破图已移除', !doc.querySelector('img:not([src])')],
              ['无 href 链接已解包', !doc.querySelector('a:not([href])')],
              ['表格保留并包裹', has('.table-wrap table')],
              ['视频加控件', has('video[controls]')],
              ['音频加控件', has('audio[controls]')],
              ['链接新窗口打开', has('a[target="_blank"]')],
              ['标题保留', has('h2')],
              ['代码块保留', has('pre code')],
              ['引用保留', has('blockquote')],
              ['figure 保留', has('figure')],
              ['hr 保留', has('hr')],
            ];
          })()
        `);
        console.log('[content]', JSON.stringify(report));
        await sleep(900);
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(outDir, 'shisui-8-formats.png'), img.toPNG());
      } catch (e) {
        console.error('[content]', e);
      }
      app.exit(0);
    });
    return;
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
  win.on('closed', () => { win = null; });
}

function broadcast(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** 抓取并入库一个已存在的订阅源（带条件请求） */
async function syncFeed(feed) {
  broadcast('refresh:status', { feedId: feed.id, state: 'loading', title: feed.title });
  try {
    const result = await fetchFeed(feed.url, { etag: feed.etag, lastModified: feed.last_modified });
    if (result.notModified) {
      store.setFeedSyncState(feed.id, { etag: feed.etag, lastModified: feed.last_modified });
      broadcast('refresh:status', { feedId: feed.id, state: 'done', inserted: 0, title: feed.title, unchanged: true });
      broadcast('feeds:changed', {});
      return { ok: true, inserted: 0, unchanged: true };
    }
    const inserted = store.upsertArticles(feed.id, result.items);
    store.setFeedSyncState(feed.id, { etag: result.etag, lastModified: result.lastModified });
    broadcast('refresh:status', { feedId: feed.id, state: 'done', inserted, title: feed.title });
    if (result.items.length) broadcast('articles:updated', { feedId: feed.id });
    broadcast('feeds:changed', {});
    return { ok: true, inserted };
  } catch (e) {
    store.setFeedSyncState(feed.id, { error: e.message });
    broadcast('refresh:status', { feedId: feed.id, state: 'error', error: e.message, title: feed.title });
    broadcast('feeds:changed', {});
    return { ok: false, error: e.message };
  }
}

async function refreshFeed(feedId) {
  const ids = feedId === 'all' ? store.listFeeds().map((f) => f.id) : [feedId];
  let ok = 0, fail = 0, inserted = 0;
  for (const id of ids) {
    const feed = store.getFeed(id);
    if (!feed) continue;
    const r = await syncFeed(feed);
    if (r.ok) { ok++; inserted += r.inserted; } else fail++;
  }
  return { ok, fail, inserted };
}

/**
 * 添加一个订阅源（解析 + 自动发现 + 入库）
 * meta: { description, authorEmail } 选填
 */
async function addOneFeed(rawUrl, meta = {}) {
  rawUrl = String(rawUrl).trim();
  if (!rawUrl) throw new Error('链接为空');
  const email = String(meta.authorEmail || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('邮箱格式不正确');
  }
  if (store.getFeedByUrl(rawUrl)) {
    return { ok: true, existed: true, message: '该订阅源已存在' };
  }

  // 地址可能是普通网页 —— 先解析为 feed，失败则自动发现
  const resolved = await resolveFeedUrl(rawUrl);
  const realUrl = resolved.url;

  let feedMeta, items;
  if (resolved.notModified) {
    // 理论上只在刷新时发生；这里按普通解析处理
    feedMeta = { title: realUrl, siteUrl: '' };
    items = [];
  } else {
    ({ meta: feedMeta, items } = await parseSafe(resolved.text, realUrl));
  }

  const feed = store.insertFeed({
    url: realUrl,
    title: meta.title || feedMeta.title, // OPML 等来源指定的标题优先
    description: meta.description || feedMeta.description || '',
    authorEmail: email,
    siteUrl: feedMeta.siteUrl,
  });
  const inserted = items.length ? store.upsertArticles(feed.id, items) : 0;
  if (resolved.etag || resolved.lastModified) {
    store.setFeedSyncState(feed.id, { etag: resolved.etag, lastModified: resolved.lastModified });
  }
  return { ok: true, existed: false, feedId: feed.id, title: feed.title, count: items.length, inserted, discovered: !!resolved.discovered };
}

async function parseSafe(xml, url) {
  const { parseFeedXml } = require('./fetcher');
  try {
    return await parseFeedXml(xml, url);
  } catch (e) {
    throw new Error(`RSS 解析失败：该地址不是有效的 RSS/Atom 源`);
  }
}

/** 解析 OPML 并逐源导入；outline 的 title/text → feeds.title，description → feeds.description */
async function importOPMLXml(xml) {
  const { parseOPML } = require('./opml');
  const outlines = parseOPML(xml).feeds;
  const results = [];
  for (const o of outlines) {
    try {
      results.push({ url: o.url, ...(await addOneFeed(o.url, { title: o.title, description: o.description })) });
      broadcast('feeds:changed', {});
    } catch (e) {
      results.push({ url: o.url, ok: false, error: e.message });
    }
  }
  return results;
}

function registerIpc() {
  ipcMain.handle('feeds:list', () => ({
    feeds: store.listFeeds(),
    unreadTotal: store.totalUnread(),
    starredTotal: store.starredCount(),
    lastAutoTs: Number(store.getMeta('lastAutoTs') || 0) || null,
  }));

  // 单个添加（含简介 / 邮箱）
  ipcMain.handle('feeds:add', async (_e, payload) => {
    const { url, description, authorEmail } = payload || {};
    try {
      const result = await addOneFeed(url, { description, authorEmail });
      broadcast('feeds:changed', {});
      if (result.ok && !result.existed && result.feedId) {
        const feed = store.getFeed(result.feedId);
        if (feed) broadcast('articles:updated', { feedId: feed.id });
      }
      return result;
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 批量添加（每行一个链接）
  ipcMain.handle('feeds:batchAdd', async (_e, urls) => {
    const list = (Array.isArray(urls) ? urls : [urls]).map((s) => String(s).trim()).filter(Boolean);
    const results = [];
    for (const url of list) {
      try {
        const r = await addOneFeed(url, {});
        results.push({ url, ...r });
        broadcast('feeds:changed', {});
      } catch (e) {
        results.push({ url, ok: false, error: e.message });
      }
    }
    broadcast('feeds:changed', {});
    return { results };
  });

  ipcMain.handle('feeds:remove', (_e, id) => {
    store.removeFeed(id);
    broadcast('feeds:changed', {});
    return true;
  });

  // 修改订阅源（标题 / 简介 / 邮箱 / 链接）
  ipcMain.handle('feeds:update', async (_e, payload) => {
    const { id, url, title, description, authorEmail } = payload || {};
    try {
      if (authorEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(authorEmail).trim())) {
        throw new Error('邮箱格式不正确');
      }
      if (url !== undefined) await require('./fetcher').assertPublicUrl(url);
      const feed = store.updateFeed(id, { url, title, description, authorEmail });
      broadcast('feeds:changed', {});
      return { ok: true, feed };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ---------- 邮件（QQ 邮箱 SMTP） ----------

  ipcMain.handle('mail:getConfig', () => {
    const { email, authCode, configured } = store.getMailConfig();
    // 授权码不出主进程，只回是否已配置与脱敏预览
    return { email, configured, authCodeMasked: authCode ? '••••••••' + authCode.slice(-4) : '' };
  });

  ipcMain.handle('mail:setConfig', (_e, { email, authCode }) => {
    email = String(email || '').trim();
    authCode = String(authCode || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('QQ 邮箱格式不正确');
    if (authCode && authCode.length < 6) throw new Error('授权码长度不对，请在 QQ 邮箱设置里重新生成');
    const cfg = store.setMailConfig(email, authCode);
    broadcast('feeds:changed', {});
    return { ok: true, configured: cfg.configured };
  });

  ipcMain.handle('mail:send', async (_e, { to, subject, body }) => {
    const { email, authCode, configured } = store.getMailConfig();
    if (!configured) throw new Error('请先在「邮箱设置」里填写 QQ 邮箱和授权码');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to || '').trim())) {
      throw new Error('收件人邮箱格式不正确（该博主可能没有留邮箱）');
    }
    const nodemailer = require('nodemailer');
    const transporter = nodemailer.createTransport({
      host: 'smtp.qq.com',
      port: 465,
      secure: true,
      auth: { user: email, pass: authCode },
    });
    try {
      await transporter.sendMail({
        from: email,
        to: String(to).trim(),
        subject: String(subject || '来自拾穗 RSS 的邮件').slice(0, 200),
        text: String(body || ''),
      });
    } finally {
      transporter.close();
    }
    return { ok: true };
  });

  ipcMain.handle('feeds:refresh', (_e, feedId) => refreshFeed(feedId));

  ipcMain.handle('articles:list', (_e, query) => store.listArticles(query || {}));

  ipcMain.handle('articles:get', (_e, id) => {
    const a = store.getArticle(id);
    if (a && !a.read) {
      store.markRead(id, true);
      broadcast('feeds:changed', {});
      return { ...a, read: 1 };
    }
    return a;
  });

  ipcMain.handle('articles:markRead', (_e, { id, read }) => {
    store.markRead(id, read);
    broadcast('feeds:changed', {});
    return true;
  });

  ipcMain.handle('articles:markAllRead', (_e, feedId) => {
    store.markAllRead(feedId);
    broadcast('feeds:changed', {});
    return true;
  });

  ipcMain.handle('articles:toggleStar', (_e, id) => {
    const starred = store.toggleStar(id);
    broadcast('feeds:changed', {});
    return starred;
  });

  ipcMain.handle('articles:fetchFull', async (_e, id) => {
    const a = store.getArticle(id);
    if (!a) throw new Error('文章不存在');
    if (a.full_html) return a.full_html;
    if (!a.link) throw new Error('该文章没有原文链接');
    try {
      const html = await extractFullContent(a.link);
      store.setFullHtml(id, html, true);
      return html;
    } catch (e) {
      store.setFullHtml(id, '', false);
      throw e;
    }
  });

  ipcMain.handle('app:exportOPML', () => store.exportOPML());

  ipcMain.handle('app:importOPML', async (_e, xml) => {
    const results = await importOPMLXml(String(xml || ''));
    broadcast('feeds:changed', {});
    return { results };
  });

  // 文件选择器导入 OPML
  ipcMain.handle('app:importOPMLFile', async () => {
    const { dialog } = require('electron');
    const picked = await dialog.showOpenDialog(win, {
      title: '导入 OPML 订阅文件',
      filters: [{ name: 'OPML 订阅文件', extensions: ['opml', 'xml'] }],
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true, results: [] };
    const xml = require('fs').readFileSync(picked.filePaths[0], 'utf8');
    const results = await importOPMLXml(xml);
    broadcast('feeds:changed', {});
    return { canceled: false, file: picked.filePaths[0], results };
  });
}

const isSmoke = process.argv.includes('--smoke') || process.env.E2E_SMOKE === '1';
const isExtractTest = process.env.E2E_EXTRACT === '1';

app.whenReady().then(() => {
  store = new Store(path.join(app.getPath('userData'), 'shisui'));
  registerIpc();

  // 全文抓取端到端自检：E2E_EXTRACT=1 electron .
  if (isExtractTest) {
    extractFullContent('https://www.ruanyifeng.com/blog/2026/09/weekly-issue-413.html')
      .then((html) => {
        console.log('[extract-test] OK length=', html.length, 'hasImg=', html.includes('<img'), 'hasH2=', /<h2/i.test(html));
        app.exit(0);
      })
      .catch((e) => {
        console.error('[extract-test] FAIL:', e.message);
        app.exit(1);
      });
    return;
  }

  createWindow();

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '文件', submenu: [{ role: 'quit', label: '退出' }] },
    { label: '编辑', submenu: [
      { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
    ] },
    { label: '视图', submenu: [
      { role: 'reload', label: '刷新界面' }, { role: 'togglefullscreen', label: '全屏' },
      { role: 'toggleDevTools', label: '开发者工具' },
    ] },
  ]));

  scheduler = createScheduler(store, () => refreshFeed('all'));
  scheduler.start();

  if (isSmoke) {
    setTimeout(() => app.exit(0), 3000);
  }
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('window-all-closed', () => {
  if (store) store.close();
  if (process.platform !== 'darwin') app.quit();
});
