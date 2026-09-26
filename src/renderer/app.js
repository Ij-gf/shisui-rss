'use strict';
/* 拾穗 RSS — 渲染层逻辑 */

const api = window.shisui;
if (!api) {
  document.body.innerHTML = '<p style="padding:48px;font-family:sans-serif;color:#6d6555">拾穗 RSS 需要在 Electron 中运行：项目目录执行 <b>npm start</b>，或使用打包后的可执行文件。</p>';
  throw new Error('shisui preload API unavailable');
}

const state = {
  feeds: [],
  unreadTotal: 0,
  starredTotal: 0,
  collection: 'all',   // 'all' | 'starred' | feedId
  filter: 'all',       // 'all' | 'unread'
  search: '',
  articles: [],
  currentId: null,
  loadingFeeds: new Set(),
  addMode: 'single',   // 'single' | 'batch'
};

// 正文短于该长度（纯文本字符数）时，打开文章自动抓取全文
const AUTO_FULL_THRESHOLD = 600;

const $ = (sel) => document.querySelector(sel);
const els = {
  mastheadDate: $('#mastheadDate'),
  feedList: $('#feedList'),
  articleList: $('#articleList'),
  listTitle: $('#listTitle'),
  listSubtitle: $('#listSubtitle'),
  listSubtitleDesc: $('#listSubtitleDesc'),
  listSubtitleMail: $('#listSubtitleMail'),
  listEmpty: $('#listEmpty'),
  emptyText: $('#emptyText'),
  readerEmpty: $('#readerEmpty'),
  reader: $('#reader'),
  readerArticle: $('#readerArticle'),
  artSource: $('#artSource'),
  artDate: $('#artDate'),
  artTitle: $('#artTitle'),
  artAuthor: $('#artAuthor'),
  artBody: $('#artBody'),
  btnStar: $('#btnStar'),
  btnMail: $('#btnMail'),
  btnFull: $('#btnFull'),
  btnOpen: $('#btnOpen'),
  fullNote: $('#fullNote'),
  editDialog: $('#editDialog'),
  editUrlInput: $('#editUrlInput'),
  editTitleInput: $('#editTitleInput'),
  editDescInput: $('#editDescInput'),
  editEmailInput: $('#editEmailInput'),
  editNote: $('#editNote'),
  mailDialog: $('#mailDialog'),
  mailSetup: $('#mailSetup'),
  mailCompose: $('#mailCompose'),
  mailNoAddr: $('#mailNoAddr'),
  mailFromInput: $('#mailFromInput'),
  mailCodeInput: $('#mailCodeInput'),
  mailToAddr: $('#mailToAddr'),
  mailSubjectInput: $('#mailSubjectInput'),
  mailBodyInput: $('#mailBodyInput'),
  mailStatus: $('#mailStatus'),
  addDialog: $('#addDialog'),
  addTextarea: $('#addTextarea'),
  feedUrlInput: $('#feedUrlInput'),
  feedDescInput: $('#feedDescInput'),
  feedEmailInput: $('#feedEmailInput'),
  importResults: $('#importResults'),
  searchInput: $('#searchInput'),
};

/* ---------- 工具 ---------- */

function fmtListDate(iso) {
  const d = new Date(iso + (typeof iso === 'string' && !iso.endsWith('Z') && !iso.includes('T') ? 'Z' : ''));
  if (isNaN(d)) return '';
  const today = new Date();
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay(d, today)) return hm;
  if (sameDay(d, yesterday)) return '昨天';
  if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function fmtFullDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · 星期${week}  ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtMasthead() {
  const d = new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · 星期${week}`;
}

// 左上角日期动态更新：每 30 秒对一次表，跨天自动换日期
function startMastheadClock() {
  let lastDay = new Date().getDate();
  const tick = () => {
    const now = new Date();
    if (now.getDate() !== lastDay || !els.mastheadDate.textContent) {
      lastDay = now.getDate();
      renderMasthead();
    }
  };
  tick();
  setInterval(tick, 30 * 1000);
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 白名单式 HTML 清洗：只保留正文需要的标签与安全属性 */
function sanitizeHtml(html) {
  const ALLOWED = new Set(['P','BR','A','IMG','H1','H2','H3','H4','H5','H6','UL','OL','LI','BLOCKQUOTE','PRE','CODE','STRONG','EM','B','I','U','S','DEL','HR','TABLE','THEAD','TBODY','TFOOT','TR','TH','TD','FIGURE','FIGCAPTION','SPAN','DIV','SUP','SUB','AUDIO','VIDEO','SOURCE']);
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  doc.querySelectorAll('script,style,iframe,object,embed,form,input,button,link,meta,noscript,svg').forEach((n) => n.remove());

  const walk = (node) => {
    for (const child of [...node.children]) {
      if (!ALLOWED.has(child.tagName)) {
        walk(child); // 先清洗子树再解包，防内联事件残留
        child.replaceWith(...child.childNodes);
        continue;
      }
      for (const attr of [...child.attributes]) {
        const name = attr.name.toLowerCase();
        const isSafeUrl = (v) => /^(https?:|mailto:)/i.test(v.trim());
        if (name.startsWith('on')) child.removeAttribute(attr.name);
        else if ((name === 'href' || name === 'src') && !isSafeUrl(attr.value)) child.removeAttribute(attr.name);
        else if (name === 'srcset') child.removeAttribute(attr.name);
        else if (!['href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'controls'].includes(name)) child.removeAttribute(attr.name);
      }
      if (child.tagName === 'A') {
        if (!child.getAttribute('href')) {
          walk(child);
          child.replaceWith(...child.childNodes);
          continue;
        }
        child.setAttribute('target', '_blank');
        child.setAttribute('rel', 'noopener noreferrer');
      }
      if (child.tagName === 'IMG') {
        if (!child.getAttribute('src')) { child.remove(); continue; } // 无安全地址的图片整个移除，不留破图
        child.setAttribute('loading', 'lazy');
      }
      if (child.tagName === 'VIDEO' || child.tagName === 'AUDIO') child.setAttribute('controls', '');
      if (child.tagName === 'TABLE') {
        // 宽表格包一层横向滚动容器，避免撑破阅读栏
        const wrap = doc.createElement('div');
        wrap.className = 'table-wrap';
        child.replaceWith(wrap);
        wrap.appendChild(child);
      }
      walk(child);
    }
  };
  walk(doc.body);

  doc.querySelectorAll('img').forEach((img) => {
    img.addEventListener('error', () => img.setAttribute('data-broken', ''), { once: true });
  });
  return doc.body.innerHTML;
}

function textLen(html) {
  return String(html || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').length;
}

/* ---------- 渲染 ---------- */

function currentFeedObj() {
  return state.feeds.find((f) => f.id === state.collection) || null;
}

function renderMasthead() {
  els.mastheadDate.textContent = fmtMasthead();
}

function renderFeeds() {
  const allBtn = document.querySelector('[data-count="all"]');
  const starBtn = document.querySelector('[data-count="starred"]');
  allBtn.textContent = state.unreadTotal || '';
  allBtn.classList.toggle('has-unread', state.unreadTotal > 0);
  starBtn.textContent = state.starredTotal || '';
  starBtn.classList.toggle('has-unread', false);
  for (const el of document.querySelectorAll('.collection-item')) {
    el.classList.toggle('active', el.dataset.collection === state.collection);
  }

  els.feedList.innerHTML = '';
  for (const feed of state.feeds) {
    const li = document.createElement('li');
    li.className = 'feed-item' + (state.collection === feed.id ? ' active' : '');
    li.dataset.id = feed.id;
    const tip = [feed.description, feed.lastError ? `上次刷新出错：${feed.lastError}` : null]
      .filter(Boolean).join('\n');
    if (tip) li.title = tip;

    const stateCls = state.loadingFeeds.has(feed.id) ? 'loading' : (feed.lastError ? 'error' : '');
    const count = feed.unread > 0 ? `<span class="feed-count has-unread">${feed.unread}</span>` : '';
    const char = (feed.title || '?').trim().charAt(0).toUpperCase();
    li.innerHTML = `
      <span class="feed-state ${stateCls}"></span>
      <span class="feed-favicon">${escapeHtml(char)}</span>
      <span class="feed-name">${escapeHtml(feed.title || feed.url)}</span>
      ${count}
      <button class="feed-edit" title="编辑订阅"><svg viewBox="0 0 24 24"><path d="M4 20l4.5-1L20 7.5 16.5 4 5 15.5 4 20z"/></svg></button>
      <button class="feed-del" title="取消订阅"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
    els.feedList.appendChild(li);
  }
}

function renderSubtitle() {
  const feed = currentFeedObj();
  if (!feed || (!feed.description && !feed.authorEmail)) {
    els.listSubtitle.hidden = true;
    return;
  }
  els.listSubtitle.hidden = false;
  els.listSubtitleDesc.textContent = feed.description || '';
  if (feed.authorEmail) {
    els.listSubtitleMail.hidden = false;
    els.listSubtitleMail.textContent = feed.authorEmail;
    els.listSubtitleMail.href = `mailto:${feed.authorEmail}`;
  } else {
    els.listSubtitleMail.hidden = true;
  }
}

function renderList() {
  const feedObj = currentFeedObj();
  els.listTitle.textContent =
    state.collection === 'all' ? '全部文章' :
    state.collection === 'starred' ? '收藏' :
    (feedObj ? feedObj.title : '全部文章');
  renderSubtitle();

  const kw = state.search.trim().toLowerCase();
  const shown = state.articles.filter((a) =>
    !kw || a.title.toLowerCase().includes(kw) || a.summary.toLowerCase().includes(kw)
  );

  els.articleList.innerHTML = '';
  for (const a of shown) {
    const li = document.createElement('li');
    li.className = 'article-item' + (a.read ? ' read' : '') + (a.id === state.currentId ? ' active' : '');
    li.dataset.id = a.id;
    const dot = a.read ? '' : '<span class="unread-dot" title="未读"></span>';
    const star = a.starred ? '<span class="art-item-star">★</span>' : '';
    li.innerHTML = `
      <div class="art-item-top">
        <span class="art-item-source">${escapeHtml(a.feedTitle)}</span>
        <span class="art-item-date">${dot}${fmtListDate(a.date ?? a.published_at)}</span>
      </div>
      <div class="art-item-title">${escapeHtml(a.title)}</div>
      <div class="art-item-snippet">${escapeHtml(a.summary)}</div>
      ${star}`;
    els.articleList.appendChild(li);
  }

  const isEmpty = shown.length === 0;
  els.listEmpty.hidden = !isEmpty;
  els.articleList.style.display = isEmpty ? 'none' : '';
  if (isEmpty) {
    let html;
    if (!state.feeds.length) {
      html = `还没有订阅源。<br><span class="empty-action" id="emptyAdd">＋ 添加第一个订阅</span>`;
    } else if (state.filter === 'unread') {
      html = `没有未读文章，安心休息。`;
    } else if (state.collection === 'starred') {
      html = `还没有收藏，点开文章右上的 ★ 即可收藏。`;
    } else {
      html = `没有匹配的文章。`;
    }
    els.emptyText.innerHTML = html;
    const add = $('#emptyAdd');
    if (add) add.addEventListener('click', () => openAddDialog());
  }
}

function renderArticle(a) {
  els.readerEmpty.hidden = true;
  els.readerArticle.hidden = false;

  els.artSource.textContent = a.feedTitle || '';
  els.artDate.textContent = fmtFullDate(a.published_at ?? a.date);
  els.artTitle.textContent = a.title;
  if (a.author) {
    els.artAuthor.hidden = false;
    els.artAuthor.textContent = a.author;
  } else {
    els.artAuthor.hidden = true;
  }

  const content = a.full_html || a.content_html || a.contentHtml || '';
  els.artBody.innerHTML = content
    ? sanitizeHtml(content)
    : `<p style="color:var(--ink-faint)">该文章在订阅源里没有正文，正在尝试抓取全文……</p>`;
  els.fullNote.hidden = !(a.full_html || a.fullHtml);
  els.btnFull.hidden = false;
  els.btnFull.disabled = false;
  els.btnFull.textContent = (a.full_html || a.fullHtml) ? '重新抓取' : '抓取全文';
  els.btnStar.classList.toggle('starred', !!(a.starred));
  els.btnOpen.hidden = !a.link;
  // 博主没留邮箱 → 邮件按钮置灰不可发
  const canMail = !!(a.authorEmail ?? a.author_email);
  els.btnMail.disabled = !canMail;
  els.btnMail.title = canMail ? `发邮件给博主（${a.authorEmail ?? a.author_email}）` : '该订阅源没有填写博主邮箱，无法发送';
  els.reader.scrollTop = 0;
}

async function openArticle(id) {
  id = /^\d+$/.test(String(id)) ? Number(id) : id;
  const a = await api.getArticle(id);
  if (!a) return;
  state.currentId = id;

  const local = state.articles.find((x) => x.id === id);
  if (local && !a.read) local.read = true;

  renderArticle(a);
  renderList();
  const item = els.articleList.querySelector(`[data-id="${id}"]`);
  if (item) item.scrollIntoView({ block: 'nearest' });

  // 正文过短且还没抓过全文 —— 自动补全
  const short = textLen(a.full_html || a.content_html || a.contentHtml) < AUTO_FULL_THRESHOLD;
  if (short && a.full_state !== 1 && a.link) {
    els.btnFull.disabled = true;
    els.btnFull.textContent = '正在抓取全文…';
    try {
      const html = await api.fetchFull(id);
      if (state.currentId === id && html) {
        els.artBody.innerHTML = sanitizeHtml(html);
        els.fullNote.hidden = false;
        els.btnFull.textContent = '重新抓取';
      }
    } catch {
      // 自动抓取失败不打扰用户，保留手动按钮
      if (state.currentId === id) els.btnFull.textContent = '抓取全文';
    } finally {
      if (state.currentId === id) els.btnFull.disabled = false;
    }
  }
}

/* ---------- 数据加载 ---------- */

async function loadFeeds() {
  const { feeds, unreadTotal, starredTotal, lastAutoTs } = await api.listFeeds();
  state.feeds = feeds;
  state.unreadTotal = unreadTotal;
  state.starredTotal = starredTotal || 0;
  state.lastAutoTs = lastAutoTs || null;
  renderFeeds();
  renderUpdateNote();
}

function renderUpdateNote() {
  const el = document.getElementById('updateNote');
  if (!el) return;
  if (state.lastAutoTs) {
    const d = new Date(state.lastAutoTs);
    const pad = (n) => String(n).padStart(2, '0');
    el.textContent = `每日 23:00 更新 · 上次 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } else {
    el.textContent = '每日 23:00 更新';
  }
}

async function loadArticles() {
  state.articles = await api.listArticles({
    feedId: state.collection,
    filter: state.filter,
    q: state.search,
  });
  renderList();
}

async function refreshAllUI() {
  await Promise.all([loadFeeds(), loadArticles()]);
}

/* ---------- 事件：左栏 ---------- */

$('#collections').addEventListener('click', (e) => {
  const btn = e.target.closest('.collection-item');
  if (!btn) return;
  state.collection = btn.dataset.collection;
  state.currentId = null;
  loadArticles().then(() => {
    els.readerEmpty.hidden = false;
    els.readerArticle.hidden = true;
  });
  renderFeeds();
  renderList();
});

els.feedList.addEventListener('click', async (e) => {
  const del = e.target.closest('.feed-del');
  const edit = e.target.closest('.feed-edit');
  const item = e.target.closest('.feed-item');
  if (!item) return;
  if (del) {
    e.stopPropagation();
    await api.removeFeed(item.dataset.id);
    if (state.collection === item.dataset.id) {
      state.collection = 'all';
      els.readerArticle.hidden = true;
      els.readerEmpty.hidden = false;
    }
    refreshAllUI();
    return;
  }
  if (edit) {
    e.stopPropagation();
    openEditDialog(Number(item.dataset.id));
    return;
  }
  state.collection = item.dataset.id;
  state.currentId = null;
  refreshAllUI();
  els.readerArticle.hidden = true;
  els.readerEmpty.hidden = false;
});

$('#btnRefreshAll').addEventListener('click', async () => {
  const btn = $('#btnRefreshAll');
  btn.disabled = true;
  btn.style.opacity = '.5';
  try { await api.refreshFeed('all'); } finally {
    btn.disabled = false;
    btn.style.opacity = '';
  }
});

$('#btnExport').addEventListener('click', async () => {
  const xml = await api.exportOPML();
  const blob = new Blob([xml], { type: 'text/xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'shisui-subscriptions.opml';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
});

// 导入 OPML：选文件 → 逐源导入 → 打开批量视图展示结果
$('#btnImportOPML').addEventListener('click', async () => {
  const { canceled, results } = await api.importOPMLFile();
  if (canceled) return;
  openAddDialog();
  switchAddMode('batch');
  showImportResults(results);
  refreshAllUI();
});

/* ---------- 事件：中栏 ---------- */

$('#filterSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-filter]');
  if (!btn) return;
  state.filter = btn.dataset.filter;
  for (const b of document.querySelectorAll('#filterSeg button')) {
    b.classList.toggle('active', b === btn);
  }
  loadArticles();
});

let searchTimer;
els.searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = els.searchInput.value;
    loadArticles();
  }, 200);
});

$('#btnMarkAll').addEventListener('click', () => {
  api.markAllRead(state.collection);
});

els.articleList.addEventListener('click', (e) => {
  const item = e.target.closest('.article-item');
  if (item) openArticle(Number(item.dataset.id));
});

/* ---------- 事件：右栏 ---------- */

els.btnStar.addEventListener('click', async () => {
  if (!state.currentId) return;
  const starred = await api.toggleStar(state.currentId);
  els.btnStar.classList.toggle('starred', starred);
  const local = state.articles.find((x) => x.id === state.currentId);
  if (local) local.starred = starred;
  renderList();
  if (state.collection === 'starred') loadArticles();
});

els.btnFull.addEventListener('click', async () => {
  if (!state.currentId) return;
  const btn = els.btnFull;
  btn.disabled = true;
  btn.textContent = '正在抓取…';
  try {
    const html = await api.fetchFull(state.currentId);
    els.artBody.innerHTML = sanitizeHtml(html);
    els.fullNote.hidden = false;
    els.fullNote.textContent = '以上内容由网页抓取生成，可能与原文排版略有出入。';
    btn.textContent = '重新抓取';
    els.reader.scrollTop = 0;
  } catch (err) {
    btn.textContent = '抓取全文';
    els.fullNote.hidden = false;
    els.fullNote.textContent = `抓取失败：${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

els.btnOpen.addEventListener('click', () => {
  const a = state.articles.find((x) => x.id === state.currentId);
  if (a && a.link) window.open(a.link, '_blank');
});

/* ---------- 事件：添加订阅弹窗 ---------- */

function switchAddMode(mode) {
  state.addMode = mode;
  $('#singleFields').hidden = mode !== 'single';
  $('#batchFields').hidden = mode !== 'batch';
  for (const b of document.querySelectorAll('#modeSeg button')) {
    b.classList.toggle('active', b.dataset.mode === mode);
  }
  els.importResults.hidden = true;
  els.importResults.innerHTML = '';
}

function openAddDialog() {
  switchAddMode('single');
  els.feedUrlInput.value = '';
  els.feedDescInput.value = '';
  els.feedEmailInput.value = '';
  els.addTextarea.value = '';
  els.importResults.hidden = true;
  els.importResults.innerHTML = '';
  els.addDialog.showModal();
  els.feedUrlInput.focus();
}

$('#btnAdd').addEventListener('click', openAddDialog);
$('#btnDialogClose').addEventListener('click', () => els.addDialog.close());
$('#modeSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-mode]');
  if (btn) switchAddMode(btn.dataset.mode);
});

function showImportResults(results) {
  els.importResults.hidden = false;
  els.importResults.innerHTML = results.map((r) => `
    <div class="import-line">
      <span class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✕'}</span>
      <span class="u" title="${escapeHtml(r.url)}">${escapeHtml(r.url)}</span>
      ${r.ok
        ? `<span class="why">${escapeHtml(r.message || r.title || (r.existed ? '已存在' : ''))}${typeof r.count === 'number' ? ` · ${r.count} 篇` : ''}</span>`
        : `<span class="why">${escapeHtml(r.error || '导入失败')}</span>`}
    </div>`).join('');
}

$('#btnAddConfirm').addEventListener('click', async () => {
  const btn = $('#btnAddConfirm');
  btn.classList.add('loading');
  btn.textContent = '正在导入…';
  try {
    if (state.addMode === 'single') {
      const url = els.feedUrlInput.value.trim();
      if (!url) { els.feedUrlInput.focus(); return; }
      const r = await api.addFeed({
        url,
        description: els.feedDescInput.value.trim(),
        authorEmail: els.feedEmailInput.value.trim(),
      });
      showImportResults([r]);
      if (r.ok) {
        els.feedUrlInput.value = '';
        els.feedDescInput.value = '';
        els.feedEmailInput.value = '';
        els.feedUrlInput.focus();
      }
    } else {
      const urls = els.addTextarea.value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (!urls.length) return;
      const { results } = await api.batchAddFeeds(urls);
      showImportResults(results);
      els.addTextarea.value = '';
    }
    refreshAllUI();
  } finally {
    btn.classList.remove('loading');
    btn.textContent = '导入';
  }
});

const PRESETS = {
  zh: [
    'https://www.ruanyifeng.com/blog/atom.xml',
    'https://sspai.com/feed',
    'https://coolshell.cn/feed',
    'https://www.geekpark.net/rss',
  ],
  en: [
    'https://hnrss.org/frontpage',
    'https://feeds.arstechnica.com/arstechnica/index',
    'https://www.smashingmagazine.com/feed/',
    'https://blog.mozilla.org/en/feed/',
  ],
  dev: [
    'https://css-tricks.com/feed/',
    'https://developer.mozilla.org/en-US/blog/rss.xml',
    'https://github.blog/feed/',
    'https://www.reddit.com/r/programming/.rss',
  ],
  curated: [
    'https://www.tmtpost.com/feed',
    'https://www.technologyreview.com/feed/',
    'https://arstechnica.com/space/feed/',
    'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114',
  ],
};

document.querySelector('.presets').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  const urls = PRESETS[chip.dataset.preset] || [];
  const existing = els.addTextarea.value.trim();
  els.addTextarea.value = (existing ? existing + '\n' : '') + urls.join('\n');
});

// 编辑订阅弹窗
let editingFeedId = null;

function openEditDialog(feedId) {
  const feed = state.feeds.find((f) => f.id === feedId);
  if (!feed) return;
  editingFeedId = feedId;
  els.editUrlInput.value = feed.url || '';
  els.editTitleInput.value = (feed.title && feed.title !== feed.url) ? feed.title : '';
  els.editDescInput.value = feed.description || '';
  els.editEmailInput.value = feed.authorEmail || '';
  els.editNote.hidden = true;
  els.editNote.textContent = '';
  els.editDialog.showModal();
  els.editUrlInput.focus();
}

$('#btnEditClose').addEventListener('click', () => els.editDialog.close());

$('#btnEditSave').addEventListener('click', async () => {
  const btn = $('#btnEditSave');
  btn.classList.add('loading');
  try {
    const r = await api.updateFeed({
      id: editingFeedId,
      url: els.editUrlInput.value.trim(),
      title: els.editTitleInput.value.trim(),
      description: els.editDescInput.value.trim(),
      authorEmail: els.editEmailInput.value.trim(),
    });
    if (!r.ok) {
      els.editNote.hidden = false;
      els.editNote.textContent = r.error || '保存失败';
      return;
    }
    els.editDialog.close();
    await refreshAllUI();
  } finally {
    btn.classList.remove('loading');
  }
});

// 邮件弹窗：配置 QQ 邮箱授权码 → 写信 → 发送
let mailArticle = null;

async function openMailDialog(article) {
  mailArticle = article;
  const cfg = await api.getMailConfig();
  els.mailDialog.showModal();

  const to = (article.authorEmail ?? article.author_email ?? '').trim();
  els.mailNoAddr.hidden = !!to;
  els.mailSetup.hidden = !!to;                 // 没留邮箱时只显示提示，不给写
  els.mailCompose.hidden = !to || !cfg.configured;
  els.mailStatus.textContent = '';
  els.mailStatus.className = 'mail-status';

  if (to && !cfg.configured) {
    els.mailFromInput.value = cfg.email || '';
    els.mailCodeInput.value = '';
    els.mailFromInput.focus();
    return;
  }
  if (to && cfg.configured) {
    els.mailToAddr.textContent = to;
    els.mailSubjectInput.value = `关于《${article.title}》`;
    els.mailBodyInput.value = `你好呀：\n\n刚在 RSS 里刷到你写的《${article.title}》，有点想法，想跟你聊聊：\n\n（在这里写你的想法～）\n\n原文在这：${article.link}\n\n—— 一个订阅了你博客的读者`;
  }
}

async function openMailSettings() {
  const cfg = await api.getMailConfig();
  mailArticle = null;
  els.mailDialog.showModal();
  els.mailNoAddr.hidden = true;
  els.mailSetup.hidden = false;
  els.mailCompose.hidden = true;
  els.mailStatus.textContent = cfg.configured ? `当前发件邮箱：${cfg.email}（授权码 ${cfg.authCodeMasked}）` : '';
  els.mailStatus.className = 'mail-status';
  els.mailFromInput.value = cfg.email || '';
  els.mailCodeInput.value = '';
  els.mailFromInput.focus();
}

$('#btnMailClose').addEventListener('click', () => els.mailDialog.close());

$('#btnMailSaveConfig').addEventListener('click', async () => {
  const btn = $('#btnMailSaveConfig');
  btn.classList.add('loading');
  try {
    await api.setMailConfig({
      email: els.mailFromInput.value.trim(),
      authCode: els.mailCodeInput.value.trim(),
    });
    if (mailArticle) {
      openMailDialog(mailArticle); // 保存后回到写信
    } else {
      els.mailDialog.close();
    }
  } catch (e) {
    els.mailStatus.textContent = e.message;
    els.mailStatus.className = 'mail-status bad';
  } finally {
    btn.classList.remove('loading');
  }
});

$('#btnMailSend').addEventListener('click', async () => {
  const btn = $('#btnMailSend');
  btn.classList.add('loading');
  btn.textContent = '发送中…';
  els.mailStatus.textContent = '';
  try {
    await api.sendMail({
      to: els.mailToAddr.textContent,
      subject: els.mailSubjectInput.value,
      body: els.mailBodyInput.value,
    });
    els.mailStatus.textContent = '✓ 已发送';
    els.mailStatus.className = 'mail-status ok';
    setTimeout(() => els.mailDialog.close(), 1200);
  } catch (e) {
    els.mailStatus.textContent = `✕ ${e.message}`;
    els.mailStatus.className = 'mail-status bad';
  } finally {
    btn.classList.remove('loading');
    btn.textContent = '发送';
  }
});

els.btnMail.addEventListener('click', async () => {
  if (!state.currentId) return;
  const a = await api.getArticle(state.currentId);
  if (a) openMailDialog(a);
});

$('#btnMailSettings').addEventListener('click', () => openMailSettings());

// 键盘导航：↑↓ / j k 选择文章
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea') || els.addDialog.open) return;
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'j' && e.key !== 'k') return;
  e.preventDefault();
  const shown = state.articles;
  if (!shown.length) return;
  const idx = shown.findIndex((a) => a.id === state.currentId);
  const next = e.key === 'ArrowDown' || e.key === 'j' ? Math.min(idx + 1, shown.length - 1) : Math.max(idx - 1, 0);
  if (shown[next]) openArticle(Number(shown[next].id));
});

/* ---------- 主进程推送 ---------- */

api.on('feeds:changed', () => loadFeeds());

api.on('articles:updated', ({ feedId }) => {
  if (state.collection === feedId || state.collection === 'all' || state.collection === 'starred') {
    loadArticles();
  }
});

api.on('refresh:status', ({ feedId, state: st }) => {
  if (st === 'loading') state.loadingFeeds.add(feedId);
  else state.loadingFeeds.delete(feedId);
  renderFeeds();
});

/* ---------- 启动 ---------- */
startMastheadClock();

// 演示/截图参数：?open=first 打开第一篇；?dialog=single|batch 打开添加弹窗；?light=1 强制浅色主题
const shotParams = new URLSearchParams(location.search);
if (shotParams.has('light')) {
  const style = document.createElement('style');
  style.textContent = '@media (prefers-color-scheme: dark) { :root { --paper:#f4f1e9; --paper-list:#f7f4ec; --paper-reader:#faf7f0; --paper-hover:#ece7d9; --paper-active:#e6e0cf; --ink:#2b2721; --ink-soft:#6d6555; --ink-faint:#a49a85; --line:#ddd6c3; --line-strong:#c9c0a9; --accent:#47614d; --accent-soft:#47614d1f; --danger:#9c4a3c; } }';
  document.head.appendChild(style);
}

refreshAllUI().then(async () => {
  const openN = parseInt(shotParams.get('open'), 10);
  if (openN > 0 && state.articles[openN - 1]) {
    await openArticle(state.articles[openN - 1].id);
  }
  if (shotParams.get('edit')) openEditDialog(Number(shotParams.get('edit')));
  const mailN = parseInt(shotParams.get('mail'), 10);
  if (mailN > 0 && state.articles[mailN - 1]) await openMailDialog(state.articles[mailN - 1]);
  const dlg = shotParams.get('dialog');
  if (dlg) {
    openAddDialog();
    if (dlg === 'batch') {
      switchAddMode('batch');
      els.addTextarea.value = 'https://www.ruanyifeng.com/blog/atom.xml\nhttps://sspai.com/feed';
    }
  }
});
