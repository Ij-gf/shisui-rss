'use strict';
/**
 * 存储层 CRUD 全链路测试：订阅源增删改查 + 文章读写 + 级联删除 + 邮箱配置
 * 运行：node scripts/test-store.js
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Store } = require('../src/main/store.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shisui-crud-'));
const store = new Store(dir);
let failed = 0;

function expect(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`}`);
}

/* ---------- 增 ---------- */
const f1 = store.insertFeed({ url: 'https://a.com/feed', title: '源A', description: '第一个', authorEmail: 'a@b.com' });
const f2 = store.insertFeed({ url: 'https://b.com/feed', title: '源B' });
store.upsertArticles(f1.id, [
  { guid: 'a1', link: 'https://a.com/1', title: '文章一', author: '作者', date: '2026-09-25T10:00:00Z', contentHtml: '<p>正文一</p>', summary: '正文一' },
  { guid: 'a2', link: 'https://a.com/2', title: '文章二', author: '', date: '2026-09-26T10:00:00Z', contentHtml: '<p>正文二</p>', summary: '正文二' },
]);
store.upsertArticles(f2.id, [
  { guid: 'b1', link: 'https://b.com/1', title: 'B 文章', author: '', date: '2026-09-26T09:00:00Z', contentHtml: '', summary: '摘要B' },
]);

/* ---------- 查 ---------- */
expect('新增 2 个订阅源', store.listFeeds().length, 2);
expect('源A 有 2 篇文章', store.listArticles({ feedId: f1.id }).length, 2);
expect('全部文章 3 篇', store.listArticles({ feedId: 'all' }).length, 3);
expect('未读过滤', store.listArticles({ feedId: 'all', filter: 'unread' }).length, 3);
expect('关键词搜索「正文一」', store.listArticles({ feedId: 'all', q: '正文一' }).length, 1);
const art1 = store.listArticles({ feedId: f1.id })[0];
expect('列表含源标题', art1.feedTitle, '源A');

/* ---------- 改 ---------- */
const updated = store.updateFeed(f1.id, { title: '源A改', description: '简介改', authorEmail: 'new@b.com' });
expect('改标题', updated.title, '源A改');
expect('改简介', updated.description, '简介改');
expect('改邮箱', updated.author_email, 'new@b.com');
const updatedUrl = store.updateFeed(f1.id, { url: 'https://a2.com/feed' });
expect('改链接', updatedUrl.url, 'https://a2.com/feed');
expect('改链接后文章仍在', store.listArticles({ feedId: f1.id }).length, 2);
let dupRejected = false;
try { store.updateFeed(f2.id, { url: 'https://a2.com/feed' }); } catch { dupRejected = true; }
expect('重复链接被拒绝', dupRejected, true);
let badUrlRejected = false;
try { store.updateFeed(f1.id, { url: 'ftp://x' }); } catch { badUrlRejected = true; }
expect('非法链接被拒绝', badUrlRejected, true);

/* ---------- 已读 / 收藏 / 全文 ---------- */
store.markRead(art1.id, true);
expect('标已读后未读数', store.listArticles({ feedId: f1.id, filter: 'unread' }).length, 1);
expect('收藏切换', store.toggleStar(art1.id), true);
expect('收藏过滤', store.listArticles({ feedId: 'starred' }).length, 1);
store.setFullHtml(art1.id, '<p>全文</p>');
expect('全文已存', store.getArticle(art1.id).full_html, '<p>全文</p>');
expect('文章带源邮箱', store.getArticle(art1.id).authorEmail, 'new@b.com');
store.markAllRead('all');
expect('全部已读', store.totalUnread(), 0);

/* ---------- 邮箱配置 ---------- */
expect('未配置', store.getMailConfig().configured, false);
store.setMailConfig('me@qq.com', 'abcd1234');
const cfg = store.getMailConfig();
expect('配置后', cfg.configured, true);
expect('邮箱正确', cfg.email, 'me@qq.com');

/* ---------- 删（级联） ---------- */
store.removeFeed(f1.id);
expect('删源后剩 1 源', store.listFeeds().length, 1);
expect('级联删文章', store.listArticles({ feedId: f1.id }).length, 0);
expect('收藏里也不再有', store.listArticles({ feedId: 'starred' }).length, 0);

store.close();
fs.rmSync(dir, { recursive: true, force: true });

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\nCRUD 25 项测试全部通过 ✓');
