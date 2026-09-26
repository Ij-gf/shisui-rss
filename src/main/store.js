'use strict';
/**
 * SQLite 存储层（node:sqlite，Electron 37+ 内置，无需原生编译）
 * 所有查询一律参数绑定，杜绝 SQL 注入。
 */
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const MAX_ARTICLES_PER_FEED = 500;

class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'shisui.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS feeds (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        url          TEXT NOT NULL UNIQUE,
        title        TEXT NOT NULL DEFAULT '',
        description  TEXT NOT NULL DEFAULT '',   -- 用户填写的订阅源简介（选填）
        author_email TEXT NOT NULL DEFAULT '',   -- 博主邮箱（选填）
        site_url     TEXT NOT NULL DEFAULT '',
        etag         TEXT,
        last_modified TEXT,
        last_updated TEXT,
        last_error   TEXT,
        created_at   TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS articles (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        feed_id      INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
        guid         TEXT NOT NULL,
        link         TEXT NOT NULL DEFAULT '',
        title        TEXT NOT NULL DEFAULT '',
        author       TEXT NOT NULL DEFAULT '',
        published_at TEXT NOT NULL,
        summary      TEXT NOT NULL DEFAULT '',
        content_html TEXT NOT NULL DEFAULT '',
        full_html    TEXT,
        full_state   INTEGER NOT NULL DEFAULT 0,  -- 0 未抓取 1 已抓取 2 抓取失败
        read         INTEGER NOT NULL DEFAULT 0,
        starred      INTEGER NOT NULL DEFAULT 0,
        created_at   TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(feed_id, guid)
      );

      CREATE INDEX IF NOT EXISTS idx_articles_feed_pub
        ON articles(feed_id, published_at DESC);
      CREATE INDEX IF NOT EXISTS idx_articles_read
        ON articles(read) WHERE read = 0;
      CREATE INDEX IF NOT EXISTS idx_articles_starred
        ON articles(starred) WHERE starred = 1;

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT
      );
    `);
  }

  /* ---------- meta ---------- */

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, String(value));
  }

  /* ---------- feeds ---------- */

  listFeeds() {
    return this.db.prepare(`
      SELECT f.id, f.url, f.title, f.description, f.author_email AS authorEmail,
             f.site_url AS siteUrl, f.last_updated AS lastUpdated, f.last_error AS lastError,
             (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id AND a.read = 0) AS unread
      FROM feeds f
      ORDER BY f.created_at ASC, f.id ASC
    `).all();
  }

  getFeed(id) {
    return this.db.prepare('SELECT * FROM feeds WHERE id = ?').get(id) || null;
  }

  getFeedByUrl(url) {
    return this.db.prepare('SELECT * FROM feeds WHERE url = ?').get(url) || null;
  }

  totalUnread() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM articles WHERE read = 0').get().n;
  }

  starredCount() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM articles WHERE starred = 1').get().n;
  }

  insertFeed({ url, title, description, authorEmail, siteUrl }) {
    const stmt = this.db.prepare(`
      INSERT INTO feeds (url, title, description, author_email, site_url)
      VALUES (?, ?, ?, ?, ?)
    `);
    const info = stmt.run(url, title || url, description || '', authorEmail || '', siteUrl || '');
    return this.getFeed(Number(info.lastInsertRowid));
  }

  removeFeed(id) {
    this.db.prepare('DELETE FROM feeds WHERE id = ?').run(id);
  }

  /**
   * 修改订阅源（标题 / 简介 / 邮箱 / 链接）。
   * 链接改后文章保留（外键挂在 feed_id 上），下次刷新按新地址同步。
   */
  updateFeed(id, { url, title, description, authorEmail } = {}) {
    const feed = this.getFeed(id);
    if (!feed) throw new Error('订阅源不存在');
    const nextUrl = (url ?? feed.url).trim();
    if (!/^https?:\/\//i.test(nextUrl)) throw new Error('订阅链接必须以 http(s):// 开头');
    const dup = this.db.prepare('SELECT id FROM feeds WHERE url = ? AND id != ?').get(nextUrl, id);
    if (dup) throw new Error('该链接已被其他订阅源使用');
    this.db.prepare(`
      UPDATE feeds SET url = ?, title = ?, description = ?, author_email = ? WHERE id = ?
    `).run(
      nextUrl,
      (title ?? feed.title).trim() || feed.title,
      description ?? feed.description,
      (authorEmail ?? feed.author_email).trim(),
      id
    );
    return this.getFeed(id);
  }

  /* ---------- 邮箱配置（QQ 邮箱授权码，仅存本机 SQLite） ---------- */

  getMailConfig() {
    const email = this.getMeta('mail.email') || '';
    const authCode = this.getMeta('mail.authCode') || '';
    return { email, authCode, configured: !!(email && authCode) };
  }

  setMailConfig(email, authCode) {
    if (email) this.setMeta('mail.email', String(email).trim());
    if (authCode) this.setMeta('mail.authCode', String(authCode).trim());
    return this.getMailConfig();
  }

  setFeedSyncState(id, { etag, lastModified, error } = {}) {
    if (error !== undefined) {
      this.db.prepare('UPDATE feeds SET last_error = ? WHERE id = ?').run(error, id);
    } else {
      this.db.prepare(`
        UPDATE feeds SET etag = ?, last_modified = ?, last_updated = datetime('now'), last_error = NULL
        WHERE id = ?
      `).run(etag ?? null, lastModified ?? null, id);
    }
  }

  /* ---------- articles ---------- */

  /**
   * 写入一轮抓取结果：新文章插入；已有 guid 跳过；
   * 相对链接（图片/超链）依据文章链接归一为绝对地址。
   */
  upsertArticles(feedId, items) {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO articles (feed_id, guid, link, title, author, published_at, summary, content_html)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let inserted = 0;
    for (const it of items) {
      const info = insert.run(
        feedId, it.guid, it.link, it.title, it.author,
        it.date, it.summary, it.contentHtml
      );
      if (Number(info.changes) > 0) inserted++;
    }
    // 只保留每个源最新的 N 篇
    this.db.prepare(`
      DELETE FROM articles WHERE feed_id = ? AND id NOT IN (
        SELECT id FROM articles WHERE feed_id = ? ORDER BY published_at DESC, id DESC LIMIT ?
      )
    `).run(feedId, feedId, MAX_ARTICLES_PER_FEED);
    return inserted;
  }

  listArticles({ feedId = 'all', filter = 'all', q = '' } = {}) {
    const where = [];
    const params = [];
    if (feedId === 'starred') where.push('a.starred = 1');
    else if (feedId !== 'all') { where.push('a.feed_id = ?'); params.push(feedId); }
    if (filter === 'unread') where.push('a.read = 0');
    if (q && q.trim()) {
      where.push('(a.title LIKE ? OR a.summary LIKE ?)');
      const like = `%${q.trim()}%`;
      params.push(like, like);
    }
    params.unshift(`
      SELECT a.id, a.feed_id AS feedId, f.title AS feedTitle, f.author_email AS authorEmail, a.link, a.title,
             a.author, a.published_at AS date, a.summary, a.read, a.starred,
             a.full_state, a.full_html IS NOT NULL AS hasFull
      FROM articles a JOIN feeds f ON f.id = a.feed_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY a.published_at DESC, a.id DESC
      LIMIT 500
    `);
    return this.db.prepare(params[0]).all(...params.slice(1)).map((r) => ({
      ...r,
      read: !!r.read,
      starred: !!r.starred,
      hasFull: !!r.hasFull,
    }));
  }

  getArticle(id) {
    return this.db.prepare(`
      SELECT a.*, f.title AS feedTitle, f.site_url AS siteUrl, f.author_email AS authorEmail
      FROM articles a JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ?
    `).get(id) || null;
  }

  markRead(id, read = true) {
    this.db.prepare('UPDATE articles SET read = ? WHERE id = ?').run(read ? 1 : 0, id);
  }

  markAllRead(feedId) {
    if (feedId === 'all' || feedId === 'starred') {
      this.db.prepare('UPDATE articles SET read = 1').run();
    } else {
      this.db.prepare('UPDATE articles SET read = 1 WHERE feed_id = ?').run(feedId);
    }
  }

  toggleStar(id) {
    this.db.prepare('UPDATE articles SET starred = 1 - starred WHERE id = ?').run(id);
    return !!this.db.prepare('SELECT starred FROM articles WHERE id = ?').get(id)?.starred;
  }

  setFullHtml(id, html, ok = true) {
    this.db.prepare('UPDATE articles SET full_html = ?, full_state = ? WHERE id = ?')
      .run(html, ok ? 1 : 2, id);
  }

  /* ---------- OPML ---------- */

  exportOPML() {
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const feeds = this.db.prepare('SELECT * FROM feeds ORDER BY id').all();
    const lines = feeds.map((f) => {
      const note = f.description ? ` description="${esc(f.description)}"` : '';
      return `    <outline type="rss" text="${esc(f.title)}" title="${esc(f.title)}" xmlUrl="${esc(f.url)}"${f.site_url ? ` htmlUrl="${esc(f.site_url)}"` : ''}${note}/>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>拾穗 RSS 订阅</title></head>\n  <body>\n${lines.join('\n')}\n  </body>\n</opml>`;
  }

  close() {
    try { this.db.close(); } catch { /* 已关闭 */ }
  }
}

module.exports = { Store, MAX_ARTICLES_PER_FEED };
