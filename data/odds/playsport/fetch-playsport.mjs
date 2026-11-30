#!/usr/bin/env node
/**
 * Refresh public NBA odds snapshots (spread + over/under) via ESPN's public
 * Scoreboard API (DraftKings / consensus lines), keeping full schema
 * compatibility with data/odds/playsport/loader.mjs and src/model.mjs.
 *
 * Replaces the brittle headless-Chrome PlaySport scraper that was blocked on
 * GitHub Actions runner IPs.
 */
import fs from 'node:fs';
import path from 'node:path';

const DIR = import.meta.dirname;
const LATEST_FILE = path.join(DIR, 'latest.json');
const ESPN_SCOREBOARD = dateCompact =>
  `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${dateCompact}`;

const ESPN_TO_NBA_ABBR = {
  ATL: 'ATL', BOS: 'BOS', BKN: 'BKN', CHA: 'CHA', CHI: 'CHI',
  CLE: 'CLE', DAL: 'DAL', DEN: 'DEN', DET: 'DET', GS: 'GSW',
  GSW: 'GSW', HOU: 'HOU', IND: 'IND', LAC: 'LAC', LAL: 'LAL',
  MEM: 'MEM', MIA: 'MIA', MIL: 'MIL', MIN: 'MIN', NO: 'NOP',
  NOP: 'NOP', NY: 'NYK', NYK: 'NYK', OKC: 'OKC', ORL: 'ORL',
  PHI: 'PHI', PHX: 'PHX', PHO: 'PHX', POR: 'POR', SA: 'SAS',
  SAS: 'SAS', SAC: 'SAC', TOR: 'TOR', UTA: 'UTA', UTAH: 'UTA',
  WAS: 'WAS', WSH: 'WAS',
};

function getMinIntervalMinutes() {
  if (process.argv.includes('--force')) return 0;
  const value = process.argv.find(arg => arg.startsWith('--min-interval-minutes='))?.split('=')[1];
  return Math.max(0, Number(value) || 0);
}

function formatDateInTz(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date).filter(x => x.type !== 'literal').map(x => [x.type, x.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function formatLocalIsoShanghai(isoUtc) {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    }).formatToParts(date).filter(x => x.type !== 'literal').map(x => [x.type, x.value]),
  );
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second}+08:00`;
}

function shiftDateKey(dateKey, days) {
  const value = new Date(`${dateKey}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function normalizeAbbr(raw) {
  const key = String(raw ?? '').trim().toUpperCase();
  return ESPN_TO_NBA_ABBR[key] ?? (key.length === 3 ? key : null);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, payload) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

function pickBestOdds(oddsList = []) {
  if (!Array.isArray(oddsList) || !oddsList.length) return null;
  const valid = oddsList.filter(o =>
    o && (Number.isFinite(Number(o.overUnder)) || Number.isFinite(Number(o.spread))),
  );
  if (!valid.length) return null;
  const complete = valid.filter(o =>
    Number.isFinite(Number(o.overUnder)) && Number.isFinite(Number(o.spread)),
  );
  return complete[0] ?? valid[0];
}

function parseEspnEvent(event, capturedAt) {
  const comp = event?.competitions?.[0];
  if (!comp) return null;
  const awayComp = comp.competitors?.find(c => c.homeAway === 'away');
  const homeComp = comp.competitors?.find(c => c.homeAway === 'home');
  const away = normalizeAbbr(awayComp?.team?.abbreviation);
  const home = normalizeAbbr(homeComp?.team?.abbreviation);
  if (!away || !home) return null;

  const odds = pickBestOdds(comp.odds);
  if (!odds) return null;

  const totalNum = odds.overUnder == null ? null : Number(odds.overUnder);
  const spreadRaw = odds.spread == null ? null : Number(odds.spread);
  const total = Number.isFinite(totalNum) && totalNum > 0 ? totalNum : null;
  const spreadFromHome = Number.isFinite(spreadRaw) ? spreadRaw : null;
  if (total == null && spreadFromHome == null) return null;

  let spreadFavorite = null;
  let spread = null;
  if (spreadFromHome != null) {
    if (spreadFromHome < 0) {
      spreadFavorite = 'home';
      spread = Math.abs(spreadFromHome);
    } else if (spreadFromHome > 0) {
      spreadFavorite = 'away';
      spread = Math.abs(spreadFromHome);
    } else {
      spreadFavorite = 'home';
      spread = 0;
    }
  }

  const startTime = event.date ? new Date(event.date).toISOString() : null;
  if (!startTime || Number.isNaN(Date.parse(startTime))) return null;
  const startTimeLocal = formatLocalIsoShanghai(startTime);
  const scheduleDate = startTimeLocal.slice(0, 10);

  const state = comp.status?.type?.state;
  const statusAtCapture = state === 'post' ? 'finished' : state === 'in' ? 'live' : 'upcoming';
  const provider = odds.provider?.name ?? 'ESPN';

  return {
    scheduleDate,
    game: {
      gameId: String(event.id ?? `${scheduleDate}:${away}:${home}`),
      startTimeLocal,
      startTime,
      away,
      home,
      awayName: awayComp?.team?.displayName ?? away,
      homeName: homeComp?.team?.displayName ?? home,
      statusAtCapture,
      provider,
      international: {
        spreadFavorite,
        spread,
        spreadFromHome,
        spreadText: String(odds.details ?? (spreadFromHome == null ? '' : `${spreadFavorite === 'home' ? home : away} -${spread}`)).trim(),
        total,
        totalText: total == null ? '' : `O/U ${total}`,
      },
      url: `https://www.espn.com/nba/game/_/gameId/${event.id ?? ''}`,
    },
  };
}

async function fetchEspnDate(dateKey) {
  const compact = dateKey.replace(/-/g, '');
  const url = ESPN_SCOREBOARD(compact);
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'nba-bao5-agent/1.0' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`ESPN scoreboard ${compact} HTTP ${res.status}`);
  const json = await res.json();
  return Array.isArray(json?.events) ? json.events : [];
}

async function main() {
  const prior = readJson(LATEST_FILE, { source: 'playsport', sourceLabel: 'ESPN / DraftKings 盘口', files: {} });
  const minIntervalMinutes = getMinIntervalMinutes();
  const previousCaptureMs = Date.parse(prior.capturedAt ?? '');
  const ageMinutes = (Date.now() - previousCaptureMs) / 60_000;
  if (minIntervalMinutes > 0 && Number.isFinite(previousCaptureMs) && ageMinutes < minIntervalMinutes) {
    console.log(`[skip] 最近一次盘口快照距今 ${Math.max(0, ageMinutes).toFixed(1)} 分钟，未达到 ${minIntervalMinutes} 分钟更新间隔`);
    return;
  }

  const capturedAt = new Date().toISOString();
  fs.mkdirSync(DIR, { recursive: true });

  // Query 4 Eastern-time dates (yesterday, today, tomorrow, +2d) to cover all
  // upcoming games in Asia/Shanghai today & tomorrow without missing late slates.
  const todayEt = formatDateInTz(new Date(), 'America/New_York');
  const queryDates = [-1, 0, 1, 2].map(offset => shiftDateKey(todayEt, offset));
  const gamesByDate = new Map();
  const seenGameIds = new Set();

  for (const etDate of queryDates) {
    try {
      const events = await fetchEspnDate(etDate);
      let matched = 0;
      for (const event of events) {
        const parsed = parseEspnEvent(event, capturedAt);
        if (!parsed) continue;
        if (seenGameIds.has(parsed.game.gameId)) continue;
        seenGameIds.add(parsed.game.gameId);
        if (!gamesByDate.has(parsed.scheduleDate)) gamesByDate.set(parsed.scheduleDate, []);
        gamesByDate.get(parsed.scheduleDate).push(parsed.game);
        matched++;
      }
      console.log(`[espn] ET ${etDate} -> ${events.length} 场赛程，其中 ${matched} 场含有效盘口`);
    } catch (error) {
      console.warn(`[espn] ET ${etDate} 读取失败：${error.message}`);
    }
  }

  if (!seenGameIds.size) {
    console.log('[warn] 本次未在 ESPN 赛程中发现带盘口的 NBA 比赛，保留现有快照');
    return;
  }

  const index = {
    ...prior,
    source: 'playsport',
    sourceLabel: 'ESPN / DraftKings 盘口',
    capturedAt,
    timezone: 'Asia/Shanghai',
    files: { ...(prior.files ?? {}) },
  };

  let written = 0;
  for (const [date, games] of [...gamesByDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    games.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime) || a.gameId.localeCompare(b.gameId));
    const file = `odds_${date}.json`;
    const payload = {
      source: 'playsport',
      upstream: 'espn-scoreboard',
      league: 'NBA',
      scheduleDate: date,
      scheduleTimezone: 'Asia/Shanghai',
      capturedAt,
      marketLabel: 'ESPN / DraftKings',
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

  // Keep the latest 30 dates in latest.json index to avoid unbounded growth
  const keptDates = Object.keys(index.files).sort().slice(-30);
  index.files = Object.fromEntries(keptDates.map(k => [k, index.files[k]]));
  index.nextStep = 'Public ESPN/DraftKings NBA main lines (spread + total) refreshed automatically without browser dependencies.';
  writeJsonAtomic(LATEST_FILE, index);
  console.log(`[done] 已更新 ${written} 个比赛日、共 ${seenGameIds.size} 场 NBA 盘口快照 -> latest.json`);
}

main().catch(error => {
  console.error(`[error] ${error.message}`);
  process.exitCode = 1;
});
