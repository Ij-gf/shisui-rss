'use strict';
/**
 * 全文抓取，双路径：
 * 1) 主路径：Node fetch（带 SSRF 校验）+ jsdom + Readability —— 快且确定性强
 * 2) 后备：隐藏 BrowserWindow 加载页面（可执行 JS，覆盖前端渲染的站点）
 */
const crypto = require('crypto');
const path = require('path');
const { JSDOM } = require('jsdom');
const { BrowserWindow } = require('electron');
const { assertPublicUrl, safeFetch, decodeBuffer, normalizeItemContent, isChallengePage, UA } = require('./fetcher');

const TIMEOUT_MS = 30000;

/** 主路径：直接抓 HTML 解析（命中人机验证页时抛出，交给真实浏览器路径） */
async function extractWithFetch(articleUrl) {
  const res = await safeFetch(articleUrl, {
    headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
  });
  if (!res.ok) throw new Error(`服务器返回 ${res.status}`);
  const finalUrl = res.url || articleUrl;
  const html = decodeBuffer(Buffer.from(await res.arrayBuffer()), res.headers.get('content-type') || '');
  if (isChallengePage(html)) throw new Error('CHALLENGE:站点启用人机验证');
  const dom = new JSDOM(html, { url: finalUrl, pretendToBeVisual: false });
  const { Readability } = require('@mozilla/readability');
  const article = new Readability(dom.window.document, { keepClasses: false }).parse();
  dom.window.close();
  if (!article || !article.content || article.textContent.trim().length < 80) {
    throw new Error('未找到正文');
  }
  if (isChallengePage(article.content)) throw new Error('CHALLENGE:站点启用人机验证');
  const normalized = normalizeItemContent(article.content, finalUrl);
  return normalized.contentHtml;
}
const pending = new Map(); // requestId -> resolve

function createHiddenWindow() {
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 768,
    webPreferences: {
      preload: path.join(__dirname, 'extract-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      images: false, // 只取正文，不下载图片，快且省流量
    },
  });
  // 阻止页面自己弹窗 / 导航劫持
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  return win;
}

/** 对外入口：先走 fetch + jsdom；命中人机验证页或失败时，用隐藏窗口（真实浏览器，可自动通过 JS 验证）兜底 */
async function extractFullContent(articleUrl) {
  await assertPublicUrl(articleUrl);
  try {
    return await extractWithFetch(articleUrl);
  } catch (e) {
    const isChallenge = String(e.message).startsWith('CHALLENGE');
    console.log('[extract] fetch 路径' + (isChallenge ? '命中人机验证页' : '失败（' + e.message + '）') + '，改用内置浏览器');
    const html = await extractWithWindow(articleUrl);
    if (isChallengePage(html)) {
      throw new Error('该站点的人机验证未自动通过，请点击「原文」在浏览器中阅读');
    }
    return html;
  }
}

/** 后备路径：隐藏窗口真实渲染页面后提取 */
function extractWithWindow(articleUrl) {
  return new Promise(async (resolve, reject) => {
    try {
      await assertPublicUrl(articleUrl);
    } catch (e) {
      return reject(e);
    }

    const requestId = crypto.randomBytes(16).toString('hex');
    const timer = setTimeout(() => {
      pending.delete(requestId);
      win.destroy();
      reject(new Error('抓取全文超时'));
    }, TIMEOUT_MS);
    const win = createHiddenWindow();

    pending.set(requestId, (result) => {
      clearTimeout(timer);
      win.destroy();
      if (result && result.ok) resolve(result.html);
      else reject(new Error((result && result.error) || '正文提取失败'));
    });

    const onIpc = (_e, payload) => {
      if (payload && payload.requestId === requestId) {
        const cb = pending.get(requestId);
        pending.delete(requestId);
        if (cb) cb(payload);
      }
    };
    win.webContents.on('will-attach-webview', (e) => e.preventDefault());
    const { ipcMain } = require('electron');
    ipcMain.once('extract:result', onIpc);

    // preload 通过 __rid 回传请求、__req 解析相对链接
    const target = new URL(articleUrl);
    target.searchParams.set('__rid', requestId);
    target.searchParams.set('__req', articleUrl);
    win.loadURL(target.href, { userAgent: UA }).catch((e) => {
      const cb = pending.get(requestId);
      pending.delete(requestId);
      clearTimeout(timer);
      win.destroy();
      reject(new Error(`页面加载失败：${e.message}`));
    });
  });
}

module.exports = { extractFullContent };
