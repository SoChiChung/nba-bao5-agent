#!/usr/bin/env node
/**
 * 每日动态 DDL 活跃窗口门控（供 GitHub Actions bao5-lineup.yml 使用）
 *
 * 目标：
 * 1. 彻底覆盖凌晨早场（如北京时间 01:xx / 02:xx / 03:xx DDL）与常规上午场；
 * 2. 仅在「当日首场开赛前 DDL 倒计时 N 小时内（默认 4 小时）」高频每 30 分钟拉取伤病并重算阵容；
 * 3. 一旦过了当日 DDL（并在 40 分钟内完成 1 次锁阵前快照冻结），即进入非活跃休眠期，
 *    直接跳过伤病拉取、模型重算、快照生成与 git 提交，大幅节省 GitHub Actions 额度。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bao5, loadConfig, LOCK_MS } from './bao5.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const historyFile = path.join(here, 'model-history.json');

const PRE_DDL_WINDOW_MS = Number(process.env.BAO5_PRE_DDL_HOURS ?? 4) * 60 * 60 * 1000;
const POST_DDL_FREEZE_GRACE_MS = 45 * 60 * 1000;
const ALWAYS_RUN_SCHEDULES = new Set([
  '0 7 * * *',   // 15:00 BJT：赛后全量回填 + 联赛日榜
  '0 11 * * *',  // 19:00 BJT：日更 + 球员位置占比 + 次日初版阵容
]);

function setOutput(key, value) {
  const outFile = process.env.GITHUB_OUTPUT;
  const line = `${key}=${value}`;
  if (outFile) fs.appendFileSync(outFile, `${line}\n`, 'utf8');
  console.log(`[ddl-gate] ${line}`);
}

function fmtBjt(ms) {
  if (!Number.isFinite(ms)) return '未知';
  return new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function readHistorySafe() {
  try { return JSON.parse(fs.readFileSync(historyFile, 'utf8')); }
  catch { return []; }
}

function buildSlateLocks(games) {
  const byDate = new Map();
  for (const g of games ?? []) {
    if (!g?.date) continue;
    const tipMs = Date.parse(g.utc);
    if (!Number.isFinite(tipMs)) continue;
    const entry = byDate.get(g.date) ?? { dateKey: g.date, minTipMs: Infinity, unfinished: false, gamesCount: 0 };
    entry.gamesCount++;
    if (tipMs < entry.minTipMs) entry.minTipMs = tipMs;
    if (g.status !== 3) entry.unfinished = true;
    byDate.set(g.date, entry);
  }
  return [...byDate.values()]
    .map(item => ({ ...item, ddlMs: item.minTipMs - LOCK_MS }))
    .sort((a, b) => a.ddlMs - b.ddlMs);
}

async function main() {
  const eventName = process.env.GITHUB_EVENT_NAME ?? 'local';
  const scheduleExpr = process.env.GITHUB_EVENT_SCHEDULE ?? '';
  const nowMs = process.env.BAO5_NOW_MS ? Number(process.env.BAO5_NOW_MS) : Date.now();

  if (eventName === 'workflow_dispatch') {
    setOutput('should_run', 'true');
    setOutput('reason', 'manual-dispatch');
    return;
  }
  if (scheduleExpr === '0 10 * * *') {
    setOutput('should_run', 'false');
    setOutput('reason', 'defense-only-schedule');
    return;
  }
  if (ALWAYS_RUN_SCHEDULES.has(scheduleExpr)) {
    setOutput('should_run', 'true');
    setOutput('reason', `fixed-maintenance:${scheduleExpr}`);
    return;
  }

  let games = [];
  try {
    const cfg = loadConfig();
    const api = new Bao5({ baseUrl: cfg.baseUrl });
    await api.login(cfg.email, cfg.password);
    games = await api.getSchedule();
  } catch (error) {
    // 赛程探测异常时宁可放行 1 次，避免漏掉真实 DDL
    console.warn(`[ddl-gate] 拉取赛程失败，降级放行本轮：${error.message}`);
    setOutput('should_run', 'true');
    setOutput('reason', 'schedule-fetch-fallback');
    return;
  }

  const slates = buildSlateLocks(games);
  const nextSlate = slates.find(s => s.unfinished && s.ddlMs > nowMs) ?? null;
  const recentLockedSlate = [...slates].reverse().find(s => s.ddlMs <= nowMs && nowMs - s.ddlMs <= POST_DDL_FREEZE_GRACE_MS) ?? null;

  if (nextSlate) {
    const msToDdl = nextSlate.ddlMs - nowMs;
    const minsToDdl = Math.round(msToDdl / 60_000);
    if (msToDdl <= PRE_DDL_WINDOW_MS) {
      console.log(`[ddl-gate] 命中高频活跃窗口：${nextSlate.dateKey}（${nextSlate.gamesCount} 场），DDL ${fmtBjt(nextSlate.ddlMs)} BJT（剩余 ${minsToDdl} 分钟）`);
      setOutput('should_run', 'true');
      setOutput('reason', `pre-ddl-active:${nextSlate.dateKey}:T-${minsToDdl}m`);
      return;
    }
  }

  if (recentLockedSlate) {
    const history = readHistorySafe();
    const row = history.find(x => x.dateKey === recentLockedSlate.dateKey);
    const alreadyFrozen = Boolean(row?.lockedRecommendation?.players?.length) && Boolean(row?.lockedPlayerForecasts?.length);
    if (!alreadyFrozen) {
      const minsAfter = Math.round((nowMs - recentLockedSlate.ddlMs) / 60_000);
      console.log(`[ddl-gate] 刚过 DDL ${minsAfter} 分钟且 ${recentLockedSlate.dateKey} 尚未冻结锁前快照，放行 1 次完成冻结`);
      setOutput('should_run', 'true');
      setOutput('reason', `post-ddl-freeze:${recentLockedSlate.dateKey}:T+${minsAfter}m`);
      return;
    }
  }

  const nextDesc = nextSlate
    ? `下一比赛日 ${nextSlate.dateKey} DDL ${fmtBjt(nextSlate.ddlMs)} BJT（剩余 ${Math.round((nextSlate.ddlMs - nowMs) / 60_000)} 分钟，超出 ${Math.round(PRE_DDL_WINDOW_MS / 3_600_000)} 小时窗口）`
    : '未来暂无未锁定比赛日';
  console.log(`[ddl-gate] 非活跃时段，跳过伤病抓取与模型计算（${nextDesc}）`);
  setOutput('should_run', 'false');
  setOutput('reason', nextSlate ? `inactive-outside-window:${nextSlate.dateKey}` : 'inactive-no-upcoming');
}

main().catch(error => {
  console.error('[ddl-gate] 异常，降级放行：', error);
  setOutput('should_run', 'true');
  setOutput('reason', 'error-fallback');
});
