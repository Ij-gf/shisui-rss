'use strict';
/**
 * 抓取与解析模块
 * - 仅允许 http/https，DNS 解析后拒绝环回/私有/保留地址，重定向逐跳校验
 * - 字符集识别（Content-Type / XML 声明），GBK 等编码正确解码
 * - 条件请求（ETag / Last-Modified），304 直接跳过
 * - 正文内相对地址依文章链接归一为绝对地址
 * - URL 不是 feed 时自动发现 RSS/Atom 地址
 */
const dns = require('dns').promises;
const net = require('net');
const cheerio = require('cheerio');
const { marked } = require('marked');
const Parser = require('rss-parser');

marked.setOptions({ gfm: true, breaks: false });

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 20000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 ShisuiRSS/1.1';

const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback',
  'metadata.google.internal', 'metadata.goog',
]);

/* ================= 安全校验 ================= */

function isPrivateIp(address) {
  if (net.isIPv4(address)) {
    const [a, b, c] = address.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;  // 192.0.0.0/24 IETF 协议保留
    if (a === 192 && b === 0 && c === 2) return true;  // 192.0.2.0/24 TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 203 && b === 0) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  const v6 = address.toLowerCase();
  if (v6 === '::' || v6 === '::1') return true;
  if (/^f[cd]/.test(v6)) return true;
  if (/^fe[89ab]/.test(v6)) return true;
  return false;
}

async function assertPublicUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error(`无效的 URL：${rawUrl}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议（收到 ${url.protocol}）`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTNAMES.has(host) || host === '0.0.0.0' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`不允许访问内部地址：${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`不允许访问私有/保留地址：${host}`);
    return url;
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true });
  } catch (e) {
    throw new Error(`域名解析失败：${host}（${e.code || e.message}）`);
  }
  if (!records.length) throw new Error(`域名解析失败：${host}`);
  for (const { address } of records) {
    if (isPrivateIp(address)) throw new Error(`域名 ${host} 解析到内网地址（${address}），已拒绝`);
  }
  return url;
}

/* ================= 底层抓取 ================= */

/** 按字节取原始缓冲，手动跟随重定向，每一跳都过安全校验 */
async function safeFetch(rawUrl, { headers = {} } = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicUrl(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'user-agent': UA, 'accept': '*/*', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.7', ...headers },
      });
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') throw new Error('请求超时');
      throw new Error(`网络请求失败：${e.message}`);
    }
    clearTimeout(timer);

    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const loc = res.headers.get('location');
      res.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`服务器返回 ${res.status} 但缺少重定向地址`);
      if (hop === MAX_REDIRECTS) throw new Error('重定向次数过多');
      current = new URL(loc, current).href;
      continue;
    }
    return res;
  }
  throw new Error('重定向次数过多');
}

/**
 * 抓取并按字符集解码为文本。
 * 解码顺序：Content-Type charset → XML/HTML 声明 → UTF-8 兜底。
 */
async function fetchDecodedText(url, { headers = {} } = {}) {
  const res = await safeFetch(url, { headers });
  if (!res.ok && res.status !== 304) throw new Error(`服务器返回 ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return { buf, res };
}

function decodeBuffer(buf, contentType = '') {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (!charset) {
    const head = buf.subarray(0, 2048).toString('latin1');
    charset = /encoding=["']([\w-]+)["']/i.exec(head)?.[1]
           || /charset=["']([\w-]+)["']/i.exec(head)?.[1];
  }
  if (charset) {
    charset = charset.toLowerCase();
    if (charset === 'gb2312' || charset === 'gbk') charset = 'gb18030'; // 超集，避免生僻字丢失
    if (charset === 'utf8') charset = 'utf-8';
    try {
      const text = new TextDecoder(charset, { fatal: false }).decode(buf);
      return text;
    } catch { /* 未知编码，落到 utf-8 */ }
  }
  return buf.toString('utf8');
}

/* ================= Feed 解析与归一 ================= */

const parser = new Parser({
  customFields: {
    item: [['content:encoded', 'contentEncoded'], ['dc:creator', 'dcCreator']],
  },
});

/** 内容是否为 Markdown 原文（没有 HTML 结构标签、但带典型 Markdown 语法） */
function looksLikeMarkdown(s) {
  if (!s) return false;
  if (/<(p|div|br|h[1-6]|ul|ol|table|img|pre|blockquote|figure)\b/i.test(s)) return false;
  return /(^|\n)\s{0,3}#{1,6}\s/.test(s)      // 标题
      || /\*\*[^*\n]+\*\*/.test(s)            // 加粗
      || /\[[^\]]+\]\([^)\s]+\)/.test(s)      // 链接
      || /(^|\n)\s{0,3}[-*+]\s/.test(s)       // 列表
      || /```/.test(s);                       // 代码块
}

/** 把正文里的相对地址改成绝对地址，并生成纯文本摘要 */
function normalizeItemContent(contentHtml, baseUrl) {
  if (!contentHtml) return { contentHtml: '', summary: '' };
  // Markdown 原文先转 HTML，保证标题/列表/表格/代码块正常渲染
  if (looksLikeMarkdown(contentHtml)) {
    try { contentHtml = marked.parse(contentHtml); } catch { /* 转换失败按 HTML 处理 */ }
  }
  const $ = cheerio.load(`<div id="__root">${contentHtml}</div>`);
  const base = baseUrl || '';
  const abs = (v) => {
    if (!v) return v;
    try { return new URL(v, base).href; } catch { return v; }
  };
  $('img').each((_, el) => {
    const $el = $(el);
    $el.attr('src', abs($el.attr('src')));
    $el.removeAttr('srcset');
    // 部分站点把真图放在 data-src，做一次兜底
    const lazy = $el.attr('data-src') || $el.attr('data-original');
    if (lazy && !$el.attr('src')) $el.attr('src', abs(lazy));
  });
  $('a').each((_, el) => {
    const $el = $(el);
    $el.attr('href', abs($el.attr('href')));
    $el.attr('target', '_blank');
  });
  $('script,style,iframe,form').remove();
  const html = $('#__root').html() || '';
  const summary = $.text().replace(/\s+/g, ' ').trim().slice(0, 300);
  return { contentHtml: html, summary };
}

/** 修复真实世界 feed 里常见的裸 &（不构成合法 XML 实体时转义） */
function escapeBareAmpersands(xml) {
  return xml.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
}

/** 不可信 XML 安全检查：拒绝 DOCTYPE / ENTITY（防 XXE / 实体炸弹） */
function assertNoXmlPrologueThreats(xml, source = 'XML') {
  const head = String(xml).slice(0, 4096);
  if (/<!DOCTYPE|<!ENTITY/i.test(head)) {
    throw new Error(`${source}包含 DOCTYPE/ENTITY 声明，已拒绝解析`);
  }
}

/** 解析 XML 文本为归一化结构 */
async function parseFeedXml(xml, fallbackTitle) {
  assertNoXmlPrologueThreats(xml, '订阅源');
  const parsed = await parser.parseString(escapeBareAmpersands(xml));
  const items = (parsed.items || []).map((it) => {
    const link = it.link || (/^https?:/i.test(it.guid || '') ? it.guid : '') || '';
    const rawContent = it['content:encoded'] || it.contentEncoded || it.content || it.summary || '';
    const { contentHtml, summary } = normalizeItemContent(rawContent, link);
    const dateRaw = it.isoDate || it.pubDate;
    const date = dateRaw && !isNaN(new Date(dateRaw)) ? new Date(dateRaw).toISOString()
               : new Date().toISOString();
    return {
      guid: it.guid || link || it.title || '',
      link,
      title: (it.title || '（无标题）').trim(),
      author: it.creator || it.dcCreator || it.author || '',
      date,
      contentHtml,
      summary,
    };
  });
  return {
    meta: {
      title: (parsed.title || '').trim() || fallbackTitle,
      siteUrl: parsed.link && /^https?:/i.test(parsed.link) ? parsed.link : '',
      description: parsed.description || '',
    },
    items,
  };
}

/** 判断文本是否为 RSS/Atom/RDF 文档：跳过 XML 声明、DOCTYPE 与注释后，根元素必须是 rss/feed/rdf */
function looksLikeFeedXml(text) {
  return /^\s*(?:<\?xml[\s\S]{0,200}?\?>)?\s*(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>[]*(?:\[[^\]]*\])?[^>]*>\s*)?<(?:\w+:)?(?:rss|feed|rdf:RDF)[\s>]/i
    .test(String(text).slice(0, 4096));
}

/**
 * 抓取一个订阅源。
 * cond: { etag, lastModified } — 命中 304 时返回 { notModified: true }
 */
async function fetchFeed(rawUrl, cond = {}) {
  const headers = { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' };
  if (cond.etag) headers['if-none-match'] = cond.etag;
  if (cond.lastModified) headers['if-modified-since'] = cond.lastModified;

  const { buf, res } = await fetchDecodedText(rawUrl, { headers });
  if (res.status === 304) return { notModified: true };

  const etag = res.headers.get('etag') || null;
  const lastModified = res.headers.get('last-modified') || null;
  const xml = decodeBuffer(buf, res.headers.get('content-type') || '');
  const { meta, items } = await parseFeedXml(xml, rawUrl);
  return { meta, items, etag, lastModified };
}

/* ================= Feed 自动发现 ================= */

/** 从 HTML 页面里发现 RSS/Atom 地址 */
function discoverFeedLinks(html, pageUrl) {
  const found = [];
  const linkTagRe = /<link\b[^>]*>/gi;
  for (const tag of html.match(linkTagRe) || []) {
    if (!/type=["']application\/(rss|atom)\+xml["']/i.test(tag)) continue;
    const href = /href=["']([^"']+)["']/i.exec(tag)?.[1];
    const title = /title=["']([^"']*)["']/i.exec(tag)?.[1] || '';
    if (href) {
      try { found.push({ href: new URL(href, pageUrl).href, title }); } catch { /* 忽略坏地址 */ }
    }
  }
  // 兜底：常见路径
  if (!found.length) {
    try {
      const u = new URL(pageUrl);
      for (const p of ['/feed', '/rss', '/atom.xml', '/feed.xml', '/rss.xml', '/index.xml']) {
        found.push({ href: u.origin + p, title: '' });
      }
    } catch { /* ignore */ }
  }
  return found;
}

/** 传入的地址可能是普通网页 —— 自动发现真正的 feed */
async function resolveFeedUrl(rawUrl, cond = {}) {
  const url = await assertPublicUrl(rawUrl);
  const headers = {};
  if (cond.etag) headers['if-none-match'] = cond.etag;
  if (cond.lastModified) headers['if-modified-since'] = cond.lastModified;
  const { buf, res } = await fetchDecodedText(rawUrl, { headers });
  if (res.status === 304) return { notModified: true, url: url.href };

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const text = decodeBuffer(buf, ct);

  const looksLikeFeed = looksLikeFeedXml(text);
  if (looksLikeFeed) {
    return { url: res.url || rawUrl, text, etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified'), discovered: false };
  }

  if (/text\/html|application\/xhtml/.test(ct) || /<html[\s>]/i.test(buf.subarray(0, 512).toString('latin1'))) {
    // 页面声明的 <link rel="alternate"> 优先，常见路径兜底（站点根 + 页面目录都试）
    const candidates = [...discoverFeedLinks(text, res.url || rawUrl)];
    const pageUrl = res.url || rawUrl;
    try {
      const root = new URL(pageUrl).origin;
      const dir = new URL('.', pageUrl).href;
      for (const p of ['/feed', '/rss', '/atom.xml', '/feed.xml', '/rss.xml', '/index.xml']) {
        for (const base of [dir, root]) {
          const href = base === root ? root + p : new URL('.' + p, dir).href;
          if (!candidates.some((c) => c.href === href)) candidates.push({ href, title: '' });
        }
      }
    } catch { /* ignore */ }
    for (const cand of candidates.slice(0, 12)) {
      try {
        const { buf: b2, res: r2 } = await fetchDecodedText(cand.href, {
          headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
        });
        const candText = decodeBuffer(b2, r2.headers.get('content-type') || '');
        if (r2.ok && looksLikeFeedXml(candText)) {
          return { url: cand.href, text: candText, etag: r2.headers.get('etag'), lastModified: r2.headers.get('last-modified'), discovered: true };
        }
      } catch { /* 试下一个候选 */ }
    }
  }
  // 最后仍按 XML 试一次，让 parser 报出可读的错误
  return { url: res.url || rawUrl, text, etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified'), discovered: false };
}

/**
 * 人机验证页识别（火山引擎 / Cloudflare / 阿里云 WAF 等通用特征）。
 * 命中时全文抓取会自动改用内置真实浏览器重试，而不是把验证页文字当正文。
 */
const CHALLENGE_MARKERS = /火山引擎|正在进行安全检测|安全检测中|人机验证|访问验证|请完成验证|verify you are human|just a moment|attention required|checking your browser|captcha/i;

function isChallengePage(text) {
  return CHALLENGE_MARKERS.test(String(text || '').slice(0, 20000));
}

module.exports = { assertPublicUrl, isPrivateIp, safeFetch, fetchFeed, resolveFeedUrl, decodeBuffer, discoverFeedLinks, parseFeedXml, normalizeItemContent, looksLikeMarkdown, escapeBareAmpersands, assertNoXmlPrologueThreats, isChallengePage, UA };
