import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ACTION_NETWORK_SCOREBOARD = compact =>
  `https://api.actionnetwork.com/web/v2/scoreboard/nba?date=${compact}`;
const ESPN_SCOREBOARD = compact =>
  `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${compact}`;
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com/SoChiChung/nba-bao5-agent/main/data/odds/playsport';
const RUNTIME_TMP_CACHE_FILE = path.join(os.tmpdir(), 'nba-bao5-public-odds-cache.json');

// ActionNetwork book priority: 15=Consensus, 68=DraftKings, 69=FanDuel, 75=BetMGM, 30=Open
const AN_BOOK_PRIORITY = ['15', '68', '69', '75', '30'];
const AN_BOOK_NAMES = {
  15: 'Consensus',
  68: 'DraftKings',
  69: 'FanDuel',
  75: 'BetMGM',
  30: 'Open',
};

export const TEAM_ABBR_MAP = {
  ATL: 'ATL', BOS: 'BOS', BKN: 'BKN', BRK: 'BKN', BK: 'BKN',
  CHA: 'CHA', CHO: 'CHA', CHH: 'CHA', CHI: 'CHI', CLE: 'CLE',
  DAL: 'DAL', DEN: 'DEN', DET: 'DET', GS: 'GSW', GSW: 'GSW',
  HOU: 'HOU', IND: 'IND', LAC: 'LAC', LAL: 'LAL', MEM: 'MEM',
  MIA: 'MIA', MIL: 'MIL', MIN: 'MIN', NO: 'NOP', NOP: 'NOP', NOH: 'NOP',
  NY: 'NYK', NYK: 'NYK', OKC: 'OKC', ORL: 'ORL', PHI: 'PHI',
  PHX: 'PHX', PHO: 'PHX', POR: 'POR', SA: 'SAS', SAS: 'SAS',
  SAC: 'SAC', TOR: 'TOR', UTA: 'UTA', UTAH: 'UTA', WAS: 'WAS', WSH: 'WAS',
};

export function normalizeTeamAbbr(raw) {
  const key = String(raw ?? '').trim().toUpperCase();
  return TEAM_ABBR_MAP[key] ?? (key.length === 3 ? key : null);
}

export function formatDateInTz(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date).filter(x => x.type !== 'literal').map(x => [x.type, x.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function formatLocalIsoShanghai(isoUtc) {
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

export function shiftDateKey(dateKey, days) {
  const value = new Date(`${dateKey}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function finiteNum(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

let cachedWinProxy;
function getWindowsSystemProxy() {
  if (cachedWinProxy !== undefined) return cachedWinProxy;
  let proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.ALL_PROXY ?? process.env.all_proxy ?? null;
  if (!proxy && process.platform === 'win32') {
    try {
      const reg = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const enabledMatch = reg.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
      const enabled = enabledMatch ? Number.parseInt(enabledMatch[1], 16) !== 0 : false;
      const serverMatch = reg.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      if (enabled && serverMatch?.[1]) {
        const raw = serverMatch[1].trim();
        const httpsEntry = raw.split(';').map(s => s.trim()).find(s => /^https?=/i.test(s));
        proxy = (httpsEntry ? httpsEntry.slice(httpsEntry.indexOf('=') + 1) : raw).trim();
        if (proxy && !/^https?:\/\//i.test(proxy)) proxy = `http://${proxy}`;
      }
    } catch {
      // No Windows system proxy configured
    }
  }
  cachedWinProxy = proxy || null;
  return cachedWinProxy;
}

export async function fetchJsonResilient(url, { timeoutMs = 7000 } = {}) {
  let primaryError = null;
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': UA,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const trimmed = text.trimStart();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      throw new Error('upstream returned non-JSON body');
    }
    return JSON.parse(trimmed);
  } catch (error) {
    primaryError = error;
  }

  const proxy = getWindowsSystemProxy();
  if (proxy && process.platform === 'win32') {
    const maxSec = String(Math.max(4, Math.ceil(timeoutMs / 1000)));
    const { stdout } = await execFileAsync('curl.exe', [
      '--ssl-no-revoke', '-sS', '-L', '--proxy', proxy, '--max-time', maxSec,
      '-H', 'Accept: application/json',
      '-H', `User-Agent: ${UA}`,
      url,
    ], { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024 });
    const trimmed = String(stdout ?? '').trimStart();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      throw primaryError ?? new Error('proxy upstream returned non-JSON body');
    }
    return JSON.parse(trimmed);
  }

  throw primaryError;
}

function buildNormalizedGameRecord({
  gameId,
  startTimeIso,
  away,
  home,
  awayName,
  homeName,
  statusAtCapture,
  provider,
  total,
  spreadFromHome,
  url,
}) {
  const validTotal = total != null && total > 0 ? Number(total.toFixed(1)) : null;
  const validSpreadHome = spreadFromHome != null ? Number(spreadFromHome.toFixed(1)) : null;
  if (validTotal == null && validSpreadHome == null) return null;

  const startTimeLocal = formatLocalIsoShanghai(startTimeIso);
  if (!startTimeLocal) return null;
  const scheduleDate = startTimeLocal.slice(0, 10);

  let spreadFavorite = null;
  let spread = null;
  let spreadText = '';
  if (validSpreadHome != null) {
    if (validSpreadHome < 0) {
      spreadFavorite = 'home';
      spread = Math.abs(validSpreadHome);
      spreadText = `${home} -${spread.toFixed(1)}`;
    } else if (validSpreadHome > 0) {
      spreadFavorite = 'away';
      spread = Math.abs(validSpreadHome);
      spreadText = `${away} -${spread.toFixed(1)}`;
    } else {
      spreadFavorite = 'home';
      spread = 0;
      spreadText = 'PK';
    }
  }

  return {
    scheduleDate,
    game: {
      gameId: String(gameId ?? `${scheduleDate}:${away}:${home}`),
      startTimeLocal,
      startTime: startTimeIso,
      away,
      home,
      awayName: awayName ?? away,
      homeName: homeName ?? home,
      statusAtCapture,
      provider,
      international: {
        spreadFavorite,
        spread,
        spreadFromHome: validSpreadHome,
        spreadText,
        total: validTotal,
        totalText: validTotal == null ? '' : `O/U ${validTotal}`,
      },
      url: url ?? '',
    },
  };
}

function extractActionNetworkLines(game) {
  const markets = game?.markets;
  if (markets && typeof markets === 'object') {
    const orderedBooks = [
      ...AN_BOOK_PRIORITY.filter(id => Object.hasOwn(markets, id)),
      ...Object.keys(markets).filter(id => !AN_BOOK_PRIORITY.includes(id)),
    ];
    let partial = null;
    for (const bookId of orderedBooks) {
      const event = markets[bookId]?.event;
      if (!event) continue;
      const homeSpreadObj = Array.isArray(event.spread) ? event.spread.find(s => s?.side === 'home') : null;
      const awaySpreadObj = Array.isArray(event.spread) ? event.spread.find(s => s?.side === 'away') : null;
      const spreadFromHome = finiteNum(homeSpreadObj?.value)
        ?? (finiteNum(awaySpreadObj?.value) != null ? -finiteNum(awaySpreadObj.value) : null);
      const overObj = Array.isArray(event.total)
        ? (event.total.find(t => t?.side === 'over') ?? event.total[0])
        : null;
      const total = finiteNum(overObj?.value);
      if (total == null && spreadFromHome == null) continue;
      const candidate = {
        total: total != null && total > 0 ? total : null,
        spreadFromHome,
        provider: AN_BOOK_NAMES[bookId] ? `ActionNetwork (${AN_BOOK_NAMES[bookId]})` : `ActionNetwork #${bookId}`,
      };
      if (candidate.total != null && candidate.spreadFromHome != null) return candidate;
      partial ??= candidate;
    }
    if (partial) return partial;
  }

  if (Array.isArray(game?.odds) && game.odds.length) {
    for (const odd of game.odds) {
      const total = finiteNum(odd?.total);
      const spreadFromHome = finiteNum(odd?.spread_home);
      if ((total != null && total > 0) || spreadFromHome != null) {
        return {
          total: total != null && total > 0 ? total : null,
          spreadFromHome,
          provider: 'ActionNetwork',
        };
      }
    }
  }
  return null;
}

export function parseActionNetworkGame(game) {
  if (!game || !Array.isArray(game.teams)) return null;
  const awayTeam = game.teams.find(t => t?.id === game.away_team_id);
  const homeTeam = game.teams.find(t => t?.id === game.home_team_id);
  const away = normalizeTeamAbbr(awayTeam?.abbr);
  const home = normalizeTeamAbbr(homeTeam?.abbr);
  if (!away || !home) return null;

  const lines = extractActionNetworkLines(game);
  if (!lines) return null;

  const startTimeIso = game.start_time ? new Date(game.start_time).toISOString() : null;
  if (!startTimeIso || Number.isNaN(Date.parse(startTimeIso))) return null;

  const rawStatus = String(game.status ?? '').toLowerCase();
  const statusAtCapture = rawStatus === 'complete' || rawStatus === 'closed'
    ? 'finished'
    : rawStatus === 'inprogress'
      ? 'live'
      : 'upcoming';

  return buildNormalizedGameRecord({
    gameId: `an-${game.id ?? `${away}-${home}`}`,
    startTimeIso,
    away,
    home,
    awayName: awayTeam?.full_name ?? away,
    homeName: homeTeam?.full_name ?? home,
    statusAtCapture,
    provider: lines.provider,
    total: lines.total,
    spreadFromHome: lines.spreadFromHome,
    url: 'https://www.actionnetwork.com/nba/odds',
  });
}

function pickBestEspnOdds(oddsList = []) {
  if (!Array.isArray(oddsList) || !oddsList.length) return null;
  const valid = oddsList.filter(o =>
    o && (finiteNum(o.overUnder) != null || finiteNum(o.spread) != null),
  );
  if (!valid.length) return null;
  const complete = valid.filter(o =>
    finiteNum(o.overUnder) != null && finiteNum(o.spread) != null,
  );
  return complete[0] ?? valid[0];
}

export function parseEspnEvent(event) {
  const comp = event?.competitions?.[0];
  if (!comp) return null;
  const awayComp = comp.competitors?.find(c => c.homeAway === 'away');
  const homeComp = comp.competitors?.find(c => c.homeAway === 'home');
  const away = normalizeTeamAbbr(awayComp?.team?.abbreviation);
  const home = normalizeTeamAbbr(homeComp?.team?.abbreviation);
  if (!away || !home) return null;

  const odds = pickBestEspnOdds(comp.odds);
  if (!odds) return null;

  const total = finiteNum(odds.overUnder);
  const spreadFromHome = finiteNum(odds.spread);
  const startTimeIso = event.date ? new Date(event.date).toISOString() : null;
  if (!startTimeIso || Number.isNaN(Date.parse(startTimeIso))) return null;

  const state = comp.status?.type?.state;
  const statusAtCapture = state === 'post' ? 'finished' : state === 'in' ? 'live' : 'upcoming';

  return buildNormalizedGameRecord({
    gameId: String(event.id ?? `${away}-${home}`),
    startTimeIso,
    away,
    home,
    awayName: awayComp?.team?.displayName ?? away,
    homeName: homeComp?.team?.displayName ?? home,
    statusAtCapture,
    provider: odds.provider?.name ?? 'ESPN / DraftKings',
    total,
    spreadFromHome,
    url: `https://www.espn.com/nba/game/_/gameId/${event.id ?? ''}`,
  });
}

function mergeParsedRecord(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const exInt = existing.game.international ?? {};
  const inInt = incoming.game.international ?? {};
  const exComplete = exInt.total != null && exInt.spreadFromHome != null;
  const inComplete = inInt.total != null && inInt.spreadFromHome != null;
  if (exComplete) return existing;
  if (inComplete) return incoming;
  return {
    scheduleDate: existing.scheduleDate,
    game: {
      ...existing.game,
      international: {
        spreadFavorite: exInt.spreadFavorite ?? inInt.spreadFavorite ?? null,
        spread: exInt.spread ?? inInt.spread ?? null,
        spreadFromHome: exInt.spreadFromHome ?? inInt.spreadFromHome ?? null,
        spreadText: exInt.spreadText || inInt.spreadText || '',
        total: exInt.total ?? inInt.total ?? null,
        totalText: exInt.totalText || inInt.totalText || '',
      },
    },
  };
}

export function gameRecordToFixture(record, capturedAt) {
  const { scheduleDate, game } = record;
  return {
    source: 'playsport',
    scheduleDate,
    startTime: game.startTime ?? null,
    updatedAt: capturedAt ?? null,
    provider: game.provider ?? null,
    participant1Abbr: game.home,
    participant2Abbr: game.away,
    international: game.international,
  };
}

export async function fetchLivePublicOdds({
  etDates = null,
  timeoutMs = 7000,
  includeEspn = process.platform !== 'win32',
  log = null,
} = {}) {
  const capturedAt = new Date().toISOString();
  const todayEt = formatDateInTz(new Date(), 'America/New_York');
  const queryDates = Array.isArray(etDates) && etDates.length
    ? [...new Set(etDates)].sort()
    : [-1, 0, 1, 2, 3, 4].map(offset => shiftDateKey(todayEt, offset));

  const mergedByMatchup = new Map();
  const providersUsed = new Set();

  const anResults = await Promise.allSettled(queryDates.map(async etDate => {
    const compact = etDate.replace(/-/g, '');
    const json = await fetchJsonResilient(ACTION_NETWORK_SCOREBOARD(compact), { timeoutMs });
    const games = Array.isArray(json?.games) ? json.games : [];
    const parsed = games.map(parseActionNetworkGame).filter(Boolean);
    return { etDate, totalEvents: games.length, parsed };
  }));

  const failedAnDates = [];
  for (let i = 0; i < queryDates.length; i++) {
    const etDate = queryDates[i];
    const outcome = anResults[i];
    if (outcome.status === 'fulfilled') {
      const { totalEvents, parsed } = outcome.value;
      if (parsed.length) providersUsed.add('ActionNetwork');
      for (const item of parsed) {
        const key = `${item.scheduleDate}|${item.game.away}|${item.game.home}`;
        mergedByMatchup.set(key, mergeParsedRecord(mergedByMatchup.get(key), item));
      }
      if (log) log(`[actionnetwork] ET ${etDate} -> ${totalEvents} 场赛程，${parsed.length} 场含有效盘口`);
    } else {
      failedAnDates.push(etDate);
      if (log) log(`[actionnetwork] ET ${etDate} 读取失败：${outcome.reason?.message ?? outcome.reason}`);
    }
  }

  const espnDates = includeEspn ? queryDates : failedAnDates;
  if (espnDates.length) {
    const espnResults = await Promise.allSettled(espnDates.map(async etDate => {
      const compact = etDate.replace(/-/g, '');
      const json = await fetchJsonResilient(ESPN_SCOREBOARD(compact), { timeoutMs: Math.min(timeoutMs, 5500) });
      const events = Array.isArray(json?.events) ? json.events : [];
      const parsed = events.map(parseEspnEvent).filter(Boolean);
      return { etDate, totalEvents: events.length, parsed };
    }));
    for (let i = 0; i < espnDates.length; i++) {
      const etDate = espnDates[i];
      const outcome = espnResults[i];
      if (outcome.status === 'fulfilled') {
        const { totalEvents, parsed } = outcome.value;
        if (parsed.length) providersUsed.add('ESPN / DraftKings');
        for (const item of parsed) {
          const key = `${item.scheduleDate}|${item.game.away}|${item.game.home}`;
          mergedByMatchup.set(key, mergeParsedRecord(mergedByMatchup.get(key), item));
        }
        if (log) log(`[espn] ET ${etDate} -> ${totalEvents} 场赛程，${parsed.length} 场含有效盘口`);
      } else if (log) {
        log(`[espn] ET ${etDate} 读取失败：${outcome.reason?.message ?? outcome.reason}`);
      }
    }
  }

  const gamesByDate = new Map();
  const fixtures = [];
  for (const record of mergedByMatchup.values()) {
    if (!gamesByDate.has(record.scheduleDate)) gamesByDate.set(record.scheduleDate, []);
    gamesByDate.get(record.scheduleDate).push(record.game);
    fixtures.push(gameRecordToFixture(record, capturedAt));
  }
  for (const list of gamesByDate.values()) {
    list.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime) || a.gameId.localeCompare(b.gameId));
  }

  const sourceLabel = providersUsed.size
    ? `${[...providersUsed].join(' + ')} 实时盘口`
    : '公开实时盘口';

  return {
    capturedAt,
    queryDates,
    gamesByDate,
    fixtures,
    sourceLabel,
  };
}

async function fetchGitHubRawPlaySportOdds({ timeoutMs = 6000 } = {}) {
  const latest = await fetchJsonResilient(`${GITHUB_RAW_BASE}/latest.json`, { timeoutMs });
  if (!latest?.files || typeof latest.files !== 'object') return null;
  const entries = Object.entries(latest.files)
    .filter(([, meta]) => meta?.file)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-6);
  const snapshots = await Promise.allSettled(
    entries.map(([scheduleDate, meta]) =>
      fetchJsonResilient(`${GITHUB_RAW_BASE}/${meta.file}`, { timeoutMs }).then(snap => ({ scheduleDate, snap })),
    ),
  );
  const fixtures = [];
  for (const res of snapshots) {
    if (res.status !== 'fulfilled') continue;
    const { scheduleDate, snap } = res.value;
    for (const game of snap?.games ?? []) {
      if (!game?.away || !game?.home || !game?.international) continue;
      fixtures.push({
        source: 'playsport',
        scheduleDate: snap.scheduleDate ?? scheduleDate,
        startTime: game.startTime ?? null,
        updatedAt: snap.capturedAt ?? latest.capturedAt ?? null,
        provider: game.provider ?? 'GitHub Snapshot',
        participant1Abbr: normalizeTeamAbbr(game.home) ?? game.home,
        participant2Abbr: normalizeTeamAbbr(game.away) ?? game.away,
        international: game.international,
      });
    }
  }
  if (!fixtures.length) return null;
  return {
    capturedAt: latest.capturedAt ?? new Date().toISOString(),
    fixtures,
    sourceLabel: 'GitHub 云端盘口快照',
    live: false,
  };
}

function computeTargetEtDates(games = []) {
  const now = Date.now();
  const todayEt = formatDateInTz(new Date(now), 'America/New_York');
  const dateSet = new Set([0, 1, 2, 3].map(offset => shiftDateKey(todayEt, offset)));
  for (const game of games) {
    if (game?.status === 3) continue;
    const utcMs = Date.parse(game?.utc ?? '');
    if (!Number.isFinite(utcMs)) continue;
    if (utcMs < now - 12 * 3600_000 || utcMs > now + 5 * 86400_000) continue;
    dateSet.add(formatDateInTz(new Date(utcMs), 'America/New_York'));
  }
  return [...dateSet].sort().slice(0, 6);
}

let runtimeMemCache = null;
let inflightRefresh = null;

export async function refreshRuntimePublicOdds({ games = [], force = false } = {}) {
  const targetEtDates = computeTargetEtDates(games);
  const now = Date.now();
  const ttlMs = force ? 60_000 : 15 * 60_000;

  if (!runtimeMemCache) {
    const diskTmp = readJson(RUNTIME_TMP_CACHE_FILE, null);
    if (diskTmp && Array.isArray(diskTmp.fixtures) && diskTmp.fixtures.length) {
      runtimeMemCache = diskTmp;
    }
  }

  if (runtimeMemCache) {
    const ageMs = now - Number(runtimeMemCache.fetchedAtMs ?? 0);
    const covered = new Set(runtimeMemCache.coveredEtDates ?? []);
    const coversAll = targetEtDates.every(d => covered.has(d));
    if (ageMs >= 0 && ageMs < ttlMs && coversAll && runtimeMemCache.fixtures?.length) {
      return runtimeMemCache;
    }
  }

  if (inflightRefresh) return inflightRefresh;

  inflightRefresh = (async () => {
    try {
      const liveResult = await fetchLivePublicOdds({
        etDates: targetEtDates,
        timeoutMs: 6500,
      });
      if (liveResult.fixtures.length > 0) {
        const payload = {
          capturedAt: liveResult.capturedAt,
          fetchedAtMs: Date.now(),
          coveredEtDates: targetEtDates,
          fixtures: liveResult.fixtures,
          sourceLabel: liveResult.sourceLabel,
          live: true,
        };
        runtimeMemCache = payload;
        try {
          fs.writeFileSync(RUNTIME_TMP_CACHE_FILE, JSON.stringify(payload), 'utf8');
        } catch {
          // Ignore read-only tmp issues
        }
        return payload;
      }

      const ghFallback = await fetchGitHubRawPlaySportOdds({ timeoutMs: 5500 }).catch(() => null);
      if (ghFallback?.fixtures?.length) {
        const payload = {
          ...ghFallback,
          fetchedAtMs: Date.now(),
          coveredEtDates: targetEtDates,
        };
        runtimeMemCache = payload;
        return payload;
      }

      if (runtimeMemCache?.fixtures?.length) return runtimeMemCache;
      return null;
    } finally {
      inflightRefresh = null;
    }
  })();

  return inflightRefresh;
}

export function mergePublicOddsFixtures(primaryFixtures = [], fallbackFixtures = []) {
  const merged = [];
  const seen = new Set();
  for (const list of [primaryFixtures, fallbackFixtures]) {
    if (!Array.isArray(list)) continue;
    for (const fixture of list) {
      if (!fixture?.participant1Abbr || !fixture?.participant2Abbr) continue;
      const key = `${fixture.scheduleDate ?? ''}|${fixture.participant2Abbr}|${fixture.participant1Abbr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(fixture);
    }
  }
  return merged;
}

export function loadPlaySportMeta(root) {
  const dir = path.join(root, 'data', 'odds', 'playsport');
  return readJson(path.join(dir, 'latest.json'), null);
}

export function loadPlaySportOdds(root) {
  const dir = path.join(root, 'data', 'odds', 'playsport');
  const latest = readJson(path.join(dir, 'latest.json'), null);
  if (!latest?.files || typeof latest.files !== 'object') return [];
  const fixtures = [];
  for (const [scheduleDate, entry] of Object.entries(latest.files)) {
    if (!entry?.file) continue;
    const snapshot = readJson(path.join(dir, entry.file), null);
    if (!Array.isArray(snapshot?.games)) continue;
    for (const game of snapshot.games) {
      if (!game?.away || !game?.home || !game?.international) continue;
      fixtures.push({
        source: 'playsport',
        scheduleDate: snapshot.scheduleDate ?? scheduleDate,
        startTime: game.startTime ?? null,
        updatedAt: snapshot.capturedAt ?? latest.capturedAt ?? null,
        provider: game.provider ?? snapshot.marketLabel ?? null,
        participant1Abbr: normalizeTeamAbbr(game.home) ?? game.home,
        participant2Abbr: normalizeTeamAbbr(game.away) ?? game.away,
        international: game.international,
      });
    }
  }
  return fixtures;
}
