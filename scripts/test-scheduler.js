'use strict';
/**
 * 调度器单元测试：注入假时钟验证 23 点窗口与补刷逻辑
 * 运行：node scripts/test-scheduler.js
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Store } = require('../src/main/store.js');
const { createScheduler } = require('../src/main/scheduler.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shisui-sched-'));
const store = new Store(dir);
store.insertFeed({ url: 'https://example.com/feed', title: '测试源' });

let refreshCount = 0;
const refreshAll = () => { refreshCount++; };

// 假时钟：从 2026-09-26 22:00 开始
let clock = new Date('2026-09-26T22:00:00').getTime();
const sched = createScheduler(store, refreshAll, { now: () => clock });
const at = (iso) => { clock = new Date(iso).getTime(); sched.tick(); };

let failed = 0;
function expect(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}（期望 ${expected}，实际 ${actual}）`);
}

// 1) 22:30 还没到窗口 → 不刷
at('2026-09-26T22:30:00');
expect('22:30 不刷新', refreshCount, 0);

// 2) 23:00 进入窗口 → 刷一次
at('2026-09-26T23:00:00');
expect('23:00 刷新一次', refreshCount, 1);

// 3) 23:30 同日重复 tick → 不刷（间隔不足 23h）
at('2026-09-26T23:30:00');
expect('23:30 不重复刷', refreshCount, 1);

// 4) 次日 0:10（距上次 1.2h）→ 不刷、不补
at('2026-09-27T00:10:00');
expect('次日 0:10 不补刷', refreshCount, 1);

// 5) 次日 23:05 → 新窗口，距上次 24h → 刷
at('2026-09-27T23:05:00');
expect('次日 23:05 再刷', refreshCount, 2);

// 6) 错过窗口：时钟跳到第三天 10:00（距上次 35h）→ 补刷
at('2026-09-29T10:00:00');
expect('错过窗口启动补刷', refreshCount, 3);

// 7) 补刷后同日 10:05 → 不刷
at('2026-09-29T10:05:00');
expect('补刷后不重复', refreshCount, 3);

// 8) 当天 23:00 距上次仅 13h → 不刷（今天已算更新过）
at('2026-09-29T23:00:00');
expect('当天 23:00 不再刷', refreshCount, 3);

// 9) 空订阅源时不空转
store.removeFeed(store.listFeeds()[0].id);
at('2026-09-30T23:10:00');
expect('无订阅源不刷新', refreshCount, 3);

store.close();
fs.rmSync(dir, { recursive: true, force: true });

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n调度器 9 项测试全部通过 ✓');
