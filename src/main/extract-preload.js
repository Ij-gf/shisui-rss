'use strict';
// 全文提取预加载脚本：在文章页面里运行 Readability
// 遇到人机验证页（火山引擎 / Cloudflare 等）时轮询等待——真实浏览器会自动执行
// 页面里的验证脚本并通过跳转，通常只需几秒。
const { ipcRenderer } = require('electron');
const params = new URLSearchParams(window.location.search);
const requestUrl = params.get('__req') || '';

const CHALLENGE_RE = /火山引擎|正在进行安全检测|安全检测中|人机验证|访问验证|请完成验证|verify you are human|just a moment|attention required|checking your browser|captcha/i;
const WAIT_LIMIT_MS = 20000;
const POLL_INTERVAL_MS = 800;

function run() {
  const requestId = params.get('__rid') || '';
  const startedAt = Date.now();

  const finish = () => {
    try {
      const doc = document.cloneNode(true);
      const { Readability } = require('@mozilla/readability');
      const article = new Readability(doc, { keepClasses: false }).parse();
      if (!article || !article.content) {
        ipcRenderer.send('extract:result', { requestId, error: '未找到正文' });
        return;
      }
      const container = document.createElement('div');
      container.innerHTML = article.content;
      container.querySelectorAll('a[href]').forEach((a) => {
        try { a.href = new URL(a.getAttribute('href'), requestUrl).href; } catch {}
      });
      container.querySelectorAll('img[src]').forEach((img) => {
        try { img.src = new URL(img.getAttribute('src'), requestUrl).href; } catch {}
      });
      ipcRenderer.send('extract:result', { requestId, ok: true, html: container.innerHTML });
    } catch (e) {
      ipcRenderer.send('extract:result', { requestId, error: e.message });
    }
  };

  // 验证页特征还在时持续等待（真实浏览器引擎会自动完成验证并刷新页面）
  const waitIfChallenge = () => {
    const text = document.body ? document.body.innerText : '';
    if (CHALLENGE_RE.test(text) && Date.now() - startedAt < WAIT_LIMIT_MS) {
      setTimeout(waitIfChallenge, POLL_INTERVAL_MS);
      return;
    }
    finish();
  };
  waitIfChallenge();
}

if (document.readyState === 'complete' || document.readyState === 'interactive') {
  setTimeout(run, 800);
} else {
  window.addEventListener('DOMContentLoaded', () => setTimeout(run, 800));
}
