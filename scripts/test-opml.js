'use strict';
/**
 * OPML 导入链路测试：解析 → 与数据库字段对应（title/description/siteUrl）
 * 运行：node scripts/test-opml.js
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const { parseOPML } = require('../src/main/opml.js');
const { Store } = require('../src/main/store.js');

let failed = 0;
function expect(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`}`);
}

/* ---------- 1. 解析项目自带的 subscriptions.opml ---------- */
const xml = fs.readFileSync(path.join(__dirname, '..', 'subscriptions.opml'), 'utf8');
const { feeds } = parseOPML(xml);
expect('解析出 8 个订阅源', feeds.length, 8);
expect('含 Hacker News', feeds.some((f) => f.title === 'Hacker News' && f.url === 'https://hnrss.org/frontpage'), true);
expect('含 36氪（www 前缀）', feeds.some((f) => f.url === 'https://www.36kr.com/feed'), true);
expect('含煎蛋（/rss）', feeds.some((f) => f.url === 'https://jandan.net/rss'), true);
expect('含个人博客 c00per', feeds.some((f) => f.title === 'c00per的博客'), true);
expect('描述字段被解析', feeds.find((f) => f.title === 'TechCrunch').description.includes('科技商业'), true);
expect('siteUrl(htmlUrl)被解析', feeds.find((f) => f.title === 'Hacker News').siteUrl, 'https://news.ycombinator.com');

/* ---------- 2. 属性顺序无关 & 实体反转义 ---------- */
const synthetic = `<?xml version="1.0"?><opml><body>
  <outline text="分组A">
    <outline description="聊 AI 与机器人 &amp; 生活" xmlUrl="https://x.com/a.xml" title="X 博客" htmlUrl="https://x.com"/>
    <outline type="rss" xmlUrl="https://y.com/b.xml?u=1&amp;t=2" text="Y 博客"/>
  </outline>
  <!-- <outline xmlUrl="https://hidden.example/feed"/> -->
  <outline xmlUrl="https://x.com/a.xml"/>
</body></opml>`;
const parsed2 = parseOPML(synthetic);
expect('属性顺序无关，解析出 2 源', parsed2.feeds.length, 2);
expect('xmlUrl 实体反转义', parsed2.feeds.find((f) => f.url.startsWith('https://y.com')).url, 'https://y.com/b.xml?u=1&t=2');
expect('description 实体反转义', parsed2.feeds[0].description, '聊 AI 与机器人 & 生活');
expect('注释中的源未混入', parsed2.feeds.some((f) => f.url.includes('hidden')), false);
expect('重复 url 去重', parsed2.feeds.filter((f) => f.url === 'https://x.com/a.xml').length, 1);

/* ---------- 3. DOCTYPE/ENTITY 拒绝 ---------- */
let rejected = false;
try {
  parseOPML('<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><opml><body><outline xmlUrl="https://e.com/f"/></body></opml>');
} catch { rejected = true; }
expect('DOCTYPE/ENTITY 被拒绝', rejected, true);

/* ---------- 4. 落库对应：title/description/siteUrl 与数据库值一致 ---------- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shisui-opml-'));
const store = new Store(dir);
for (const f of parsed2.feeds) {
  // 与 main.js importOPMLXml 相同的入库路径（真实导入时 title/description 来自 OPML，抓取后补全 feed 元数据）
  store.insertFeed({
    url: f.url,
    title: f.title || '来自源的标题',
    description: f.description,
    authorEmail: '',
    siteUrl: f.siteUrl,
  });
}
const inDb = store.listFeeds();
expect('数据库 2 个订阅源', inDb.length, 2);
expect('DB title 对应 OPML title', inDb.find((f) => f.url === 'https://x.com/a.xml').title, 'X 博客');
expect('DB description 对应 OPML description', inDb.find((f) => f.url === 'https://x.com/a.xml').description, '聊 AI 与机器人 & 生活');
expect('DB siteUrl 对应 OPML htmlUrl', inDb.find((f) => f.url === 'https://x.com/a.xml').siteUrl, 'https://x.com');

store.close();
fs.rmSync(dir, { recursive: true, force: true });

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\nOPML 导入链路 16 项测试全部通过 ✓');
