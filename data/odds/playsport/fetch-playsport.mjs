#!/usr/bin/env node
/**
 * Refresh public NBA odds snapshots (spread + over/under) via ActionNetwork
 * Consensus/DraftKings/FanDuel + ESPN Scoreboard dual-source engine, keeping
 * full schema compatibility with data/odds/playsport/loader.mjs and src/model.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  fetchLivePublicOdds,
  formatDateInTz,
  shiftDateKey,
} from './loader.mjs';

const DIR = import.meta.dirname;
const LATEST_FILE = path.join(DIR, 'latest.json');

function getMinIntervalMinutes() {
  if (process.argv.includes('--force')) return 0;
  const value = process.argv.find(arg => arg.startsWith('--min-interval-minutes='))?.split('=')[1];
  return Math.max(0, Number(value) || 0);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, payload) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

async function main() {
  const prior = readJson(LATEST_FILE, { source: 'playsport', sourceLabel: 'ActionNetwork + ESPN 实时盘口', files: {} });
  const minIntervalMinutes = getMinIntervalMinutes();
  const previousCaptureMs = Date.parse(prior.capturedAt ?? '');
  const ageMinutes = (Date.now() - previousCaptureMs) / 60_000;
  if (minIntervalMinutes > 0 && Number.isFinite(previousCaptureMs) && ageMinutes < minIntervalMinutes) {
    console.log(`[skip] 最近一次盘口快照距今 ${Math.max(0, ageMinutes).toFixed(1)} 分钟，未达到 ${minIntervalMinutes} 分钟更新间隔`);
    return;
  }

  fs.mkdirSync(DIR, { recursive: true });
  const todayEt = formatDateInTz(new Date(), 'America/New_York');
  const etDates = [-1, 0, 1, 2, 3, 4].map(offset => shiftDateKey(todayEt, offset));

  const { capturedAt, gamesByDate, fixtures, sourceLabel } = await fetchLivePublicOdds({
    etDates,
    timeoutMs: 12_000,
    log: msg => console.log(msg),
  });

  if (!fixtures.length) {
    console.log('[warn] 本次未在公开赛程源中发现带盘口的 NBA 比赛，保留现有快照');
    return;
  }

  const index = {
    ...prior,
    source: 'playsport',
    sourceLabel,
    capturedAt,
    timezone: 'Asia/Shanghai',
    files: { ...(prior.files ?? {}) },
  };

  let written = 0;
  for (const [date, games] of [...gamesByDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const file = `odds_${date}.json`;
    const payload = {
      source: 'playsport',
      upstream: 'actionnetwork+espn',
      league: 'NBA',
      scheduleDate: date,
      scheduleTimezone: 'Asia/Shanghai',
      capturedAt,
      marketLabel: sourceLabel,
      games,
    };
    writeJsonAtomic(path.join(DIR, file), payload);
    index.files[date] = {
      file,
      games: games.length,
      status: games.every(g => g.statusAtCapture === 'finished') ? 'finished' : 'upcoming',
    };
    written++;
    for (const g of games) {
      console.log(`[game] ${date} ${g.away} @ ${g.home} spread=${g.international.spreadFromHome ?? '—'} total=${g.international.total ?? '—'} (${g.provider})`);
    }
  }

  const sortedDates = Object.keys(index.files).sort();
  if (sortedDates.length > 30) {
    for (const stale of sortedDates.slice(0, sortedDates.length - 30)) {
      delete index.files[stale];
    }
  }

  writeJsonAtomic(LATEST_FILE, index);
  console.log(`[done] 已写入 ${written} 个比赛日盘口快照（共 ${fixtures.length} 场比赛，capturedAt=${capturedAt}）`);
}

main().catch(error => {
  console.error(`[fatal] 盘口抓取异常：${error.stack ?? error.message}`);
  process.exitCode = 1;
});
