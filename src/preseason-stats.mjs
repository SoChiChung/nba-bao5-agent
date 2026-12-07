import fs from 'node:fs';
import path from 'node:path';

const CACHE_TTL_MS = 8 * 60 * 60 * 1000;
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const STAT_FIELDS = [
  ['points', ['points', 'pts']], ['rebounds', ['rebounds', 'reb']], ['assists', ['assists', 'ast']],
  ['steals', ['steals', 'stl']], ['blocks', ['blocks', 'blk']], ['turnovers', ['turnovers', 'tov']],
];
const averageStatLine = games => Object.fromEntries(STAT_FIELDS.map(([name, aliases]) => {
  const values = games.map(game => {
    const raw = aliases.map(key => game?.[key]).find(value => value != null && value !== '');
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }).filter(value => value != null);
  return [name, mean(values)];
}));
export const isPreseasonGame = game => game?.phase === 'preseason' || game?.label === '季前赛' || /preseason/i.test(game?.label ?? '');
const seasonType = game => String(game?.seasonType ?? game?.season_type ?? '').toLowerCase().replace(/[\s_-]/g, '');
export function currentNBASeasonLabel(now = new Date()) {
  const year = now.getUTCFullYear() - (now.getUTCMonth() < 7 ? 1 : 0);
  return `${year}-${String((year + 1) % 100).padStart(2, '0')}`;
}

function hydrateRegularFromSeasonLogs(cachePlayers, seasonLogs, seasonLabel) {
  const logPlayers = seasonLogs?.players;
  if (!logPlayers || typeof logPlayers !== 'object') return;
  for (const [id, entry] of Object.entries(logPlayers)) {
    const rawLogs = Array.isArray(entry?.logs) ? entry.logs : [];
    if (!rawLogs.length) continue;
    const regular = rawLogs
      .filter(g => Number(g?.minutes ?? g?.min ?? 0) > 0 && (!g.seasonType || seasonType(g) === 'regular' || seasonType(g) === 'regularseason'))
      .slice()
      .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
    if (!regular.length) continue;
    const latestDate = String(regular[0]?.date ?? '').slice(0, 10) || null;
    const existing = cachePlayers[String(id)];
    if (existing?.regularSeasonGames > 0 && existing?.regularSeasonLabel === seasonLabel && existing?.recentRegularLastDate && latestDate && existing.recentRegularLastDate >= latestDate) {
      continue;
    }
    const latestRegular = regular.slice(0, 20);
    const regularFantasy = latestRegular.map(g => Number(g.bao5 ?? g.fantasy)).filter(Number.isFinite);
    if (!regularFantasy.length) continue;
    const regularMinutes = latestRegular.map(g => Number(g.minutes ?? g.min)).filter(Number.isFinite);
    const latestSix = latestRegular.slice(0, 6);
    const latestSixFantasy = latestSix.map(g => Number(g.bao5 ?? g.fantasy)).filter(Number.isFinite);
    const latestSixMinutes = latestSix.map(g => Number(g.minutes ?? g.min)).filter(Number.isFinite);
    const recentSixAverage = mean(latestSixFantasy);
    const recentSixStdDev = latestSixFantasy.length >= 2
      ? Math.sqrt(latestSixFantasy.reduce((sum, value) => sum + (value - recentSixAverage) ** 2, 0) / (latestSixFantasy.length - 1))
      : null;
    cachePlayers[String(id)] = {
      ...(existing ?? {}),
      regularSeasonGames: regularFantasy.length,
      regularSeasonLabel: seasonLabel,
      averageRegularFantasy: mean(regularFantasy),
      averageRegularMinutes: mean(regularMinutes),
      recentRegularGames: latestSixFantasy.length,
      recentRegularAverageFantasy: recentSixAverage,
      recentRegularAverageMinutes: mean(latestSixMinutes),
      recentRegularStdDevFantasy: recentSixStdDev,
      recentRegularCoefficientOfVariation: recentSixStdDev != null && recentSixAverage > 0 ? recentSixStdDev / recentSixAverage : null,
      recentRegularWindow: 6,
      recentRegularLastDate: latestDate,
      regularStatAverages: averageStatLine(latestRegular),
      recentRegularStatAverages: averageStatLine(latestSix),
    };
  }
}

/** Load/cache BAO5's current-season player logs and attach preseason/regular features with strict time bounds. */
export async function attachPreseasonStats(api, players, {
  teamCodes,
  fetchTeamCodes = null,
  seasonLogs = null,
  cachePath,
  fallbackCachePath,
  vettedFallbackPath,
  refresh = true,
  recentLimit = 120,
  concurrency = 16,
  maxDurationMs = 0,
  now = Date.now(),
}) {
  let cache = { players: {} };
  try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch { /* first run */ }
  if (!Object.keys(cache.players ?? {}).length && fallbackCachePath) {
    try { cache = JSON.parse(fs.readFileSync(fallbackCachePath, 'utf8')); } catch { /* no bundled cache */ }
  }
  let vettedFallbacks = { players: {} };
  try { vettedFallbacks = JSON.parse(fs.readFileSync(vettedFallbackPath, 'utf8')); } catch { /* no curated fallback */ }
  cache.players ??= {};

  const currentSeason = currentNBASeasonLabel(new Date(now));
  if (seasonLogs) {
    hydrateRegularFromSeasonLogs(cache.players, seasonLogs, currentSeason);
  }

  const httpTeams = fetchTeamCodes ?? teamCodes;
  const selected = players
    .filter(player => player.active !== false && (!httpTeams || httpTeams.has(player.team)))
    .sort((a, b) => Number(b.energy ?? 0) - Number(a.energy ?? 0) || Number(b.gamesPlayed ?? 0) - Number(a.gamesPlayed ?? 0));
  const stale = refresh ? selected.filter(player => {
    const saved = cache.players[String(player.id)];
    return !saved || now - Date.parse(saved.fetchedAt ?? '') >= CACHE_TTL_MS;
  }) : [];

  let cursor = 0;
  let fetched = 0;
  const failures = [];
  const startedAt = Date.now();
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 12), stale.length);
  const safeLimit = Math.max(15, Math.min(120, Number(recentLimit) || 120));

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < stale.length) {
      if (maxDurationMs > 0 && Date.now() - startedAt >= maxDurationMs) break;
      const player = stale[cursor++];
      try {
        const response = await api.get(`/api/nba/player-log?id=${encodeURIComponent(player.id)}&recent=${safeLimit}`);
        if (!response.ok || !response.json) { failures.push({ id: String(player.id), error: `球员日志 HTTP ${response.status}` }); continue; }
        const rows = response.json.recent ?? [];
        const games = rows.filter(game => seasonType(game) === 'preseason' || /preseason|季前赛/i.test(String(game?.seasonLabel ?? game?.label ?? '')));
        const fantasies = games.map(game => Number(game.fantasy)).filter(Number.isFinite);
        const recentFantasy = games.slice(0, 3).map(game => Number(game.fantasy)).filter(Number.isFinite);
        const minutes = games.map(game => Number(game.min)).filter(Number.isFinite);
        const regularSeason = rows.filter(game => seasonType(game) === 'regular' || seasonType(game) === 'regularseason').slice().sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
        const latestSeason = regularSeason[0]?.seasonLabel;
        const latestRegular = regularSeason.filter(game => !latestSeason || game.seasonLabel === latestSeason).slice(0, 20);
        const regularFantasy = latestRegular.map(game => Number(game.fantasy)).filter(Number.isFinite);
        const regularMinutes = latestRegular.map(game => Number(game.min)).filter(Number.isFinite);
        const latestSix = latestRegular.slice(0, 6);
        const latestSixFantasy = latestSix.map(game => Number(game.fantasy)).filter(Number.isFinite);
        const latestSixMinutes = latestSix.map(game => Number(game.min)).filter(Number.isFinite);
        const recentSixAverage = mean(latestSixFantasy);
        const recentSixStdDev = latestSixFantasy.length >= 2 ? Math.sqrt(latestSixFantasy.reduce((sum, value) => sum + (value - recentSixAverage) ** 2, 0) / (latestSixFantasy.length - 1)) : null;
        const previous = cache.players[String(player.id)] ?? {};
        cache.players[String(player.id)] = {
          ...previous,
          fetchedAt: new Date(now).toISOString(),
          games: fantasies.length ? fantasies.length : Number(previous.games ?? 0),
          averageFantasy: fantasies.length ? mean(fantasies) : previous.averageFantasy ?? null,
          recentAverageFantasy: recentFantasy.length ? mean(recentFantasy) : previous.recentAverageFantasy ?? null,
          averageMinutes: minutes.length ? mean(minutes) : previous.averageMinutes ?? null,
          regularSeasonGames: regularFantasy.length ? regularFantasy.length : Number(previous.regularSeasonGames ?? 0),
          regularSeasonLabel: latestSeason ?? previous.regularSeasonLabel ?? null,
          averageRegularFantasy: regularFantasy.length ? mean(regularFantasy) : (previous.averageRegularFantasy ?? null),
          averageRegularMinutes: regularMinutes.length ? mean(regularMinutes) : (previous.averageRegularMinutes ?? null),
          recentRegularGames: latestSixFantasy.length ? latestSixFantasy.length : Number(previous.recentRegularGames ?? 0),
          recentRegularAverageFantasy: latestSixFantasy.length ? recentSixAverage : (previous.recentRegularAverageFantasy ?? null),
          recentRegularAverageMinutes: latestSixMinutes.length ? mean(latestSixMinutes) : (previous.recentRegularAverageMinutes ?? null),
          recentRegularStdDevFantasy: latestSixFantasy.length ? recentSixStdDev : (previous.recentRegularStdDevFantasy ?? null),
          recentRegularCoefficientOfVariation: latestSixFantasy.length
            ? (recentSixStdDev != null && recentSixAverage > 0 ? recentSixStdDev / recentSixAverage : null)
            : (previous.recentRegularCoefficientOfVariation ?? null),
          recentRegularWindow: 6,
          recentRegularLastDate: latestRegular[0]?.date ?? previous.recentRegularLastDate ?? null,
          regularStatAverages: latestRegular.length ? averageStatLine(latestRegular) : (previous.regularStatAverages ?? null),
          recentRegularStatAverages: latestSix.length ? averageStatLine(latestSix) : (previous.recentRegularStatAverages ?? null),
          lastDate: games[0]?.date ?? previous.lastDate ?? null,
        };
        fetched++;
      } catch (error) { failures.push({ id: String(player.id), error: error.message }); }
    }
  });
  await Promise.all(workers);
  if (fetched && cachePath) {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify({ updatedAt: new Date(now).toISOString(), players: cache.players }, null, 2) + '\n', 'utf8');
    } catch { /* ignore transient or read-only fs errors */ }
  }
  const enriched = players.map(player => {
    const fetchedStats = cache.players[String(player.id)];
    const fallbackStats = vettedFallbacks.players?.[String(player.id)];
    const stats = Number(fetchedStats?.games) > 0 || Number(fetchedStats?.regularSeasonGames) > 0 ? fetchedStats : fallbackStats ?? fetchedStats;
    if (!teamCodes?.has(player.team) || !stats) return player;
    return {
      ...player,
      ...(stats.games ? { preseasonStats: stats } : {}),
      ...(stats.regularSeasonGames && stats.regularSeasonLabel === currentSeason ? {
        currentSeasonStats: {
          games: stats.regularSeasonGames,
          averageFantasy: stats.averageRegularFantasy,
          averageMinutes: stats.averageRegularMinutes,
          recentGames: stats.recentRegularGames,
          recentAverageFantasy: stats.recentRegularAverageFantasy,
          recentAverageMinutes: stats.recentRegularAverageMinutes,
          recentStdDevFantasy: stats.recentRegularStdDevFantasy ?? null,
          recentCoefficientOfVariation: stats.recentRegularCoefficientOfVariation ?? null,
          lastDate: stats.recentRegularLastDate,
          season: stats.regularSeasonLabel,
          statAverages: stats.regularStatAverages ?? null,
          recentStatAverages: stats.recentRegularStatAverages ?? null,
        },
      } : {}),
      ...(stats.regularSeasonGames ? { historicalStats: { games: stats.regularSeasonGames, season: stats.regularSeasonLabel, averageFantasy: stats.averageRegularFantasy, averageMinutes: stats.averageRegularMinutes, source: stats.regularSeasonSource ?? stats.source ?? null } } : {}),
    };
  });
  const covered = enriched.filter(player => player.preseasonStats?.games).length;
  const historicalCovered = enriched.filter(player => player.historicalStats?.games).length;
  return { players: enriched, fetched, covered, historicalCovered, staleFailures: failures.length, failures };
}
