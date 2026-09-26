'use strict';
/**
 * 每日调度：每个订阅源每天 23:00~24:00 自动刷新一次。
 * - 以时间戳判断「今天是否已自动刷新」，23 点窗口内补上
 * - 窗口期电脑关机 / 未打开时，下次启动自动补刷一次
 */

const WINDOW_HOUR = 23;      // 23:00 进入窗口
const MIN_INTERVAL_MS = 23 * 3600 * 1000;   // 距上次自动刷新不足 23h 则不重复刷
const CATCHUP_INTERVAL_MS = 26 * 3600 * 1000; // 超过 26h 未刷（错过昨日窗口）则启动补刷

function createScheduler(store, refreshAll, { now = () => Date.now() } = {}) {
  let timer = null;

  function tick() {
    const nowMs = now();
    const hour = new Date(nowMs).getHours();
    const last = Number(store.getMeta('lastAutoTs') || 0);

    if (hour === WINDOW_HOUR && nowMs - last >= MIN_INTERVAL_MS) {
      store.setMeta('lastAutoTs', nowMs);
      if (!store.listFeeds().length) return;
      console.log('[scheduler] 进入 23 点窗口，刷新全部订阅源');
      refreshAll();
      return;
    }

    // 错过窗口的补刷：不是 23 点，但距上次自动刷新已超过 26 小时
    if (hour !== WINDOW_HOUR && last > 0 && nowMs - last >= CATCHUP_INTERVAL_MS) {
      if (!store.listFeeds().length) return;
      store.setMeta('lastAutoTs', nowMs);
      console.log('[scheduler] 检测到错过每日更新窗口，启动补刷');
      refreshAll();
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      // 启动时立刻检查一次（覆盖「昨天 23 点没开机」的场景）
      const nowMs = now();
      const last = Number(store.getMeta('lastAutoTs') || 0);
      if (last > 0 && nowMs - last >= CATCHUP_INTERVAL_MS && store.listFeeds().length) {
        store.setMeta('lastAutoTs', nowMs);
        setTimeout(() => {
          console.log('[scheduler] 启动补刷');
          refreshAll();
        }, 5000); // 等 UI 就绪再刷
      }
      timer = setInterval(tick, 30 * 1000);
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createScheduler };
