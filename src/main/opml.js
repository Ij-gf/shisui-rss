'use strict';
/**
 * OPML 解析：提取 outline 的完整属性，供导入时与数据库字段对应。
 * - 解析前剥离注释、拒绝 DOCTYPE/ENTITY（防 XXE）
 * - title/text 任意一个有值即视为标题；description 对应订阅源简介
 */
const { assertNoXmlPrologueThreats } = require('./fetcher');

const ATTR_RE = /([a-zA-Z:-]+)="([^"]*)"/g;

function unescapeXmlAttr(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x?[0-9a-fA-F]+;/g, (m) => {
      const num = /^&#x/i.test(m) ? parseInt(m.slice(3, -1), 16) : parseInt(m.slice(2, -1), 10);
      return Number.isFinite(num) ? String.fromCodePoint(num) : m;
    })
    .replace(/&amp;/g, '&');
}

function parseOPML(xml) {
  assertNoXmlPrologueThreats(xml, 'OPML');
  const cleaned = String(xml).replace(/<!--[\s\S]*?-->/g, ''); // 注释里的源不导入

  const feeds = [];
  const seen = new Set();
  for (const match of cleaned.matchAll(/<outline\b([^>]*)>/gi)) {
    const attrs = {};
    for (const pair of match[1].matchAll(ATTR_RE)) {
      attrs[pair[1].toLowerCase()] = unescapeXmlAttr(pair[2]);
    }
    const url = (attrs.xmlurl || '').trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue; // 无链接的分组节点 / 重复项跳过
    seen.add(url);
    feeds.push({
      url,
      title: attrs.text || attrs.title || '', // text 是 OPML 约定的显示名，优先于 title
      description: attrs.description || '',
      siteUrl: attrs.htmlurl || '',
    });
  }
  return { feeds };
}

module.exports = { parseOPML, unescapeXmlAttr };
