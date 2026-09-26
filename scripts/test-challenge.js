'use strict';
/**
 * 人机验证页识别测试：验证页必须被识别，正常文章页不能误伤
 * 运行：node scripts/test-challenge.js
 */
const { isChallengePage, safeFetch, decodeBuffer, fetchFeed } = require('../src/main/fetcher.js');

let failed = 0;
function expect(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
}

(async () => {
  // 真实 36氪文章页 = 火山引擎验证页
  const feed = await fetchFeed('https://www.36kr.com/feed');
  const link = feed.items[0].link;
  const res = await safeFetch(link);
  const html = decodeBuffer(Buffer.from(await res.arrayBuffer()), res.headers.get('content-type') || '');
  expect('36氪验证页被识别', isChallengePage(html), true);

  // 正常页面不误伤
  const res2 = await safeFetch('https://jandan.net/p/123904');
  const html2 = decodeBuffer(Buffer.from(await res2.arrayBuffer()), res2.headers.get('content-type') || '');
  expect('煎蛋正常文章页不误伤', isChallengePage(html2), false);

  // 常见平台的特征样本
  expect('Cloudflare Just a moment', isChallengePage('<title>Just a moment...</title>'), true);
  expect('阿里云 WAF 验证', isChallengePage('请完成验证后继续访问'), true);
  expect('英文 verify 提示', isChallengePage('Please verify you are human'), true);
  expect('普通正文不误伤', isChallengePage('<p>今天聊聊人机交互中的验证码设计史。</p>'), false);

  if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
  console.log('\n人机验证识别 6 项测试全部通过 ✓');
})();
