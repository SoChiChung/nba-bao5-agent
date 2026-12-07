/**
 * NBA Fantasy 数据构建：把官方 bootstrap / fixtures / 逐场日志 / 五位置防守合成前端与脚本共用的载荷。
 *
 * 抽出来的原因：/api/nba-fantasy 与 data/fantasy/record-predictions.mjs 必须用**同一份**逻辑，
 * 否则「落盘记录」与「界面上看到的预测」不是同一个模型，后面的 loss 就没有意义。
 */
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normEn } from '../data/history-player/name-map.mjs';

const execFileAsync = promisify(execFile);

export const FANTASY_BASE = 'https://nba-fantasy-service.allaboutfantasy.workers.dev/api';
export const FANTASY_APP_API = 'https://nba-fantasy-app.allaboutfantasy.workers.dev/api';
/** 载荷里保留多少个未来比赛日（前端「规划到哪个比赛日」的上限，也是模型窗口上限）。 */
export const FUTURE_EVENT_LIMIT = 60;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const number = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
/** 落盘/传输前统一收敛小数位：592 名球员的原始浮点会把载荷撑到 1MB 以上。 */
const round = (value, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round(number(value) * factor) / factor;
};

let cachedProxy;
/** 本机 Windows 常需经 Clash 出网；线上 linux 走原生 fetch。 */
export function getSystemHttpsProxy() {
  if (cachedProxy !== undefined) return cachedProxy;
  let proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.ALL_PROXY ?? process.env.all_proxy ?? null;
  if (!proxy && process.platform === 'win32') {
    try {
      const result = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const value = result.match(/ProxyServer\s+REG_SZ\s+(.+)/i)?.[1]?.trim();
      if (value) {
        const httpsEntry = value.split(';').map(item => item.trim()).find(item => /^https?:/i.test(item));
        proxy = (httpsEntry ? httpsEntry.slice(httpsEntry.indexOf('=') + 1) : value).replace(/^http=/i, '');
        if (proxy && !/^https?:\/\//i.test(proxy)) proxy = `http://${proxy}`;
      }
    } catch { /* 没有配置系统代理 */ }
  }
  cachedProxy = proxy || null;
  return cachedProxy;
}

export async function fetchFantasyJson(url) {
  const proxy = getSystemHttpsProxy();
  if (proxy && process.platform === 'win32') {
    const { stdout } = await execFileAsync('curl.exe', ['--ssl-no-revoke', '--proxy', proxy, '--max-time', '20', '--fail-with-body', '--silent', '--show-error', url], { encoding: 'utf8', maxBuffer: 15 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`NBA Fantasy 上游请求失败（HTTP ${response.status}）`);
  return response.json();
}

export function median(values) {
  const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export const STAT_KEYS = ['pts', 'reb', 'ast', 'blk', 'stl'];
const FIVE_POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'];
/** 位置组：1 = Back Court（PG/SG），2 = Front Court（SF/PF/C）。 */
const GROUP_BY_POSITION_NAME = { PG: 1, SG: 1, SF: 2, PF: 2, C: 2 };
/**
 * 位置防守数据（data/position/defense_vs_position.json）用的是两字母旧缩写，
 * 而 NBA Fantasy 的 team.short_name 是官方三字母。不做归一会有 5 支球队查不到
 * 对位系数、静默退化成「无修正」：GS/NO/NY/PHO/SA ↔ GSW/NOP/NYK/PHX/SAS。
 */
const DEFENSE_TEAM_ALIAS = { GS: 'GSW', NO: 'NOP', NY: 'NYK', PHO: 'PHX', SA: 'SAS' };
const normalizeDefenseTeam = team => {
  const key = String(team ?? '').toUpperCase();
  return DEFENSE_TEAM_ALIAS[key] ?? key;
};

/** 官方 scoring 是放大 10 倍的口径，统一换算成「每 1 单位统计 = 几分」。 */
export function scoringWeights(gameConfig) {
  const scoring = gameConfig?.scoring ?? {};
  return {
    pts: number(scoring.points_scored, 10) / 10,
    reb: number(scoring.rebounds, 10) / 10,
    ast: number(scoring.assists, 20) / 10,
    blk: number(scoring.blocks, 30) / 10,
    stl: number(scoring.steals, 30) / 10,
  };
}

/**
 * 由位置防守表同时构建：
 * 1) 精细 5 位置（PG/SG/SF/PF/C）分项防守强度：byPosRatios.get(`${TEAM}:${POS}`)
 * 2) 兜底 2 位置组（1=后场, 2=前场）分项防守强度：ratios.get(`${TEAM}:${group}`)
 */
export function buildOpponentDefense(rows) {
  const byTeamGroup = new Map();
  const byTeamPos = new Map();
  for (const row of rows ?? []) {
    const pos = String(row.Position ?? '').toUpperCase();
    const group = GROUP_BY_POSITION_NAME[pos];
    if (!group) continue;
    const teamAbbr = normalizeDefenseTeam(row.Team);
    const gKey = `${teamAbbr}:${group}`;
    const pKey = `${teamAbbr}:${pos}`;
    const gBucket = byTeamGroup.get(gKey) ?? { pts: [], reb: [], ast: [], blk: [], stl: [] };
    const pBucket = byTeamPos.get(pKey) ?? { pts: [], reb: [], ast: [], blk: [], stl: [] };
    for (const stat of STAT_KEYS) {
      const source = { pts: 'PTS', reb: 'REB', ast: 'AST', blk: 'BLK', stl: 'STL' }[stat];
      const value = Number(row[source]);
      if (Number.isFinite(value)) {
        gBucket[stat].push(value);
        pBucket[stat].push(value);
      }
    }
    byTeamGroup.set(gKey, gBucket);
    byTeamPos.set(pKey, pBucket);
  }

  const averageMap = sourceMap => {
    const out = new Map();
    for (const [key, bucket] of sourceMap) {
      const entry = {};
      for (const stat of STAT_KEYS) entry[stat] = bucket[stat].length ? bucket[stat].reduce((s, v) => s + v, 0) / bucket[stat].length : null;
      out.set(key, entry);
    }
    return out;
  };

  const averagedGroup = averageMap(byTeamGroup);
  const averagedPos = averageMap(byTeamPos);

  const league = {};
  for (const group of [1, 2]) {
    league[group] = {};
    for (const stat of STAT_KEYS) {
      const values = [...averagedGroup.entries()].filter(([key]) => key.endsWith(`:${group}`)).map(([, entry]) => entry[stat]).filter(Number.isFinite);
      league[group][stat] = values.length ? values.reduce((s, v) => s + v, 0) / values.length : null;
    }
  }
  const leagueByPos = {};
  for (const pos of FIVE_POSITIONS) {
    leagueByPos[pos] = {};
    for (const stat of STAT_KEYS) {
      const values = [...averagedPos.entries()].filter(([key]) => key.endsWith(`:${pos}`)).map(([, entry]) => entry[stat]).filter(Number.isFinite);
      leagueByPos[pos][stat] = values.length ? values.reduce((s, v) => s + v, 0) / values.length : null;
    }
  }

  const ratios = new Map();
  for (const [key, entry] of averagedGroup) {
    const group = Number(key.split(':')[1]);
    const ratio = {};
    for (const stat of STAT_KEYS) {
      const baseline = league[group][stat];
      ratio[stat] = Number.isFinite(entry[stat]) && baseline ? clamp(entry[stat] / baseline, 0.6, 1.5) : 1;
    }
    ratios.set(key, ratio);
  }

  const byPosRatios = new Map();
  for (const [key, entry] of averagedPos) {
    const pos = key.split(':')[1];
    const ratio = {};
    for (const stat of STAT_KEYS) {
      const baseline = leagueByPos[pos]?.[stat];
      ratio[stat] = Number.isFinite(entry[stat]) && baseline ? clamp(entry[stat] / baseline, 0.6, 1.5) : 1;
    }
    byPosRatios.set(key, ratio);
  }

  return { ratios, byPosRatios, league, leagueByPos };
}

/** 读取球员真实五位置出场分布（按归一化英文名或 NBA 官方 code 索引）。 */
function loadPositionShareIndex(readJson) {
  const byCode = new Map();
  const byName = new Map();
  try {
    const doc = readJson('data/player-position/positions.json', null);
    for (const item of doc?.players ?? []) {
      const dist = item?.distribution;
      if (!dist || typeof dist !== 'object') continue;
      const clean = {};
      let sum = 0;
      for (const pos of FIVE_POSITIONS) {
        const val = Math.max(0, Number(dist[pos] ?? 0));
        if (val > 0) { clean[pos] = val; sum += val; }
      }
      if (sum <= 0) continue;
      const normalized = Object.fromEntries(Object.entries(clean).map(([p, v]) => [p, v / sum]));
      const primary = item.primary && FIVE_POSITIONS.includes(String(item.primary).toUpperCase())
        ? String(item.primary).toUpperCase()
        : Object.entries(normalized).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      const record = { distribution: normalized, primary };
      if (item.bao5Id != null) byCode.set(String(item.bao5Id), record);
      const en = normEn(item.name ?? item.englishName ?? '');
      if (en) byName.set(en, record);
    }
  } catch { /* 若缺失则平稳回退到前后场两组对位 */ }
  return { byCode, byName };
}

/**
 * 逐场日志 → 每位球员最近的比赛（新的在前）。
 * 只保留常规赛，避免季前赛分钟数稀释近期权重。
 */
export function recentGamesByCode(logPayload, limit = 6) {
  const map = new Map();
  for (const [code, entry] of Object.entries(logPayload?.players ?? {})) {
    const games = (entry.logs ?? []).filter(game => game.seasonType === 'regular' && Number(game.minutes) > 0)
      .slice()
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, limit)
      .map(game => ({
        date: String(game.date),
        opp: game.oppAbbr ? String(game.oppAbbr) : null,
        minutes: number(game.minutes),
        pts: number(game.points),
        reb: number(game.rebounds),
        ast: number(game.assists),
        blk: number(game.blocks),
        stl: number(game.steals),
      }));
    if (games.length) map.set(String(code), games);
  }
  return map;
}

/**
 * 预估分的标尺：已结算比赛日里「当天实际最高 5 人分数」。
 */
function buildBenchmarks(fixtures) {
  const weights = { points_scored: 1, rebounds: 1, assists: 2, blocks: 3, steals: 3 };
  const byEvent = new Map();
  for (const fixture of fixtures ?? []) {
    const key = Number(fixture.event);
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(fixture);
  }
  const days = [];
  for (const [eventId, games] of byEvent) {
    if (!games.length || games.some(game => game.finished !== true)) continue;
    const perPlayer = new Map();
    for (const game of games) {
      for (const block of game.stats ?? []) {
        const weight = weights[block.identifier] ?? 0;
        if (!weight) continue;
        for (const side of ['h', 'a']) for (const row of block[side] ?? []) {
          perPlayer.set(row.element, (perPlayer.get(row.element) ?? 0) + Number(row.value) * weight);
        }
      }
    }
    const values = [...perPlayer.values()].sort((a, b) => b - a);
    if (values.length < 10) continue;
    days.push({ eventId, games: games.length, best5: round(values.slice(0, 5).reduce((sum, value) => sum + value, 0), 1) });
  }
  if (!days.length) return null;
  const average = days.reduce((sum, day) => sum + day.best5, 0) / days.length;
  return {
    settledEvents: days.length,
    best5Average: round(average, 1),
    best5Median: round(median(days.map(day => day.best5)), 1),
    days,
  };
}

function groupOf(position) {
  return Number(position) === 1 ? 1 : 2;
}

/**
 * 构建 /api/nba-fantasy 的完整载荷。
 */
export async function buildFantasyPayload(deps, { fetchJson = fetchFantasyJson } = {}) {
  const [bootstrap, fixturePayload, currentPayload] = await Promise.all([
    fetchJson(`${FANTASY_BASE}/bootstrap`),
    fetchJson(`${FANTASY_BASE}/fixtures`),
    fetchJson(`${FANTASY_BASE}/current_event`),
  ]);
  const source = bootstrap?.data;
  const fixtures = fixturePayload?.data;
  if (!source?.elements?.length || !Array.isArray(fixtures)) throw new Error('NBA Fantasy 数据格式不完整');

  const currentEvent = Number(currentPayload?.event ?? source.events?.find(event => event.is_current)?.id ?? 1);
  const allEvents = (source.events ?? []).filter(event => Number(event.id) >= currentEvent).slice(0, FUTURE_EVENT_LIMIT);
  const futureEventIds = new Set(allEvents.map(event => Number(event.id)));
  const teams = (source.teams ?? []).map(team => ({ id: String(team.id), name: team.name, shortName: team.short_name }));
  const teamById = new Map(teams.map(team => [team.id, team]));

  const etDate = iso => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(iso));

  // 记录最近已打过/正在打的比赛日期（解决窗口第 1 个比赛日查不到昨天比赛导致 B2B 恒为 false 的漏判）
  const recentTeamDatesObj = {};
  for (const fixture of fixtures) {
    if (!fixture?.kickoff_time) continue;
    const d = etDate(fixture.kickoff_time);
    for (const tid of [String(fixture.team_h), String(fixture.team_a)]) {
      recentTeamDatesObj[tid] ??= [];
      if (!recentTeamDatesObj[tid].includes(d)) recentTeamDatesObj[tid].push(d);
    }
  }
  for (const tid of Object.keys(recentTeamDatesObj)) {
    recentTeamDatesObj[tid].sort();
  }

  const opponentsByTeam = new Map();
  for (const fixture of fixtures) {
    if (!futureEventIds.has(Number(fixture.event))) continue;
    const home = String(fixture.team_h), away = String(fixture.team_a);
    if (!opponentsByTeam.has(home)) opponentsByTeam.set(home, new Set());
    if (!opponentsByTeam.has(away)) opponentsByTeam.set(away, new Set());
    opponentsByTeam.get(home).add(away);
    opponentsByTeam.get(away).add(home);
  }

  const defenseRows = deps.combineDefense(deps.readJson('data/position/defense_vs_position.json', {})).rows ?? [];
  const defense = buildOpponentDefense(defenseRows);
  const posShareIndex = loadPositionShareIndex(deps.readJson);
  const logPayload = deps.readJson('data/history-player/current-season-logs.json', {});
  const recentByCode = recentGamesByCode(logPayload);
  const weights = scoringWeights(source.game_config);

  // 位置先验：同位置组内样本 ≥3 场球员的场均中位数，用于收缩。
  const rawAverages = new Map();
  for (const element of source.elements) {
    const ppg = number(element.points_per_game);
    const total = number(element.total_points);
    const games = ppg > 0 ? total / ppg : 0;
    const safeGames = games > 0 && games < 200 ? games : 0;
    const minutesTotal = number(element.minutes);
    rawAverages.set(String(element.id), {
      games: safeGames,
      minutes: safeGames ? minutesTotal / safeGames : 0,
      pts: safeGames ? number(element.points_scored) / safeGames : 0,
      reb: safeGames ? number(element.rebounds) / safeGames : 0,
      ast: safeGames ? number(element.assists) / safeGames : 0,
      blk: safeGames ? number(element.blocks) / safeGames : 0,
      stl: safeGames ? number(element.steals) / safeGames : 0,
    });
  }
  const priors = {};
  for (const group of [1, 2]) {
    const members = source.elements.filter(element => groupOf(element.element_type) === group)
      .map(element => rawAverages.get(String(element.id)))
      .filter(entry => entry && entry.games >= 3);
    priors[group] = {
      minutes: median(members.map(entry => entry.minutes)) || 20,
      pts: median(members.map(entry => entry.pts)) || 6,
      reb: median(members.map(entry => entry.reb)) || 3,
      ast: median(members.map(entry => entry.ast)) || 2,
      blk: median(members.map(entry => entry.blk)) || 0.3,
      stl: median(members.map(entry => entry.stl)) || 0.5,
    };
  }

  const calibration = deps.readJson('data/fantasy/calibration.json', null);
  const SHRINK_K = 2;

  const players = source.elements.map(element => {
    const teamId = String(element.team);
    const position = Number(element.element_type);
    const group = groupOf(position);
    const fullName = [element.first_name, element.second_name].filter(Boolean).join(' ');
    const raw = rawAverages.get(String(element.id));
    const code = element.code ? String(element.code) : null;
    const recentGames = code ? recentByCode.get(code) ?? [] : [];
    const prior = priors[group];
    const games = raw?.games ?? 0;
    const shrink = stat => {
      const observed = raw?.[stat] ?? 0;
      return (games * observed + SHRINK_K * prior[stat]) / (games + SHRINK_K);
    };
    const source_ = games >= 3 ? 'official-aggregate' : games > 0 ? 'official-partial' : 'position-prior';

    const posShare = (code && posShareIndex.byCode.get(code)) ?? posShareIndex.byName.get(normEn(fullName)) ?? null;
    const historyByOpponent = {};
    const opponentDefense = {};
    for (const opponentId of opponentsByTeam.get(teamId) ?? []) {
      const opponent = teamById.get(opponentId);
      if (!opponent) continue;
      const history = deps.matchupSignal(fullName, opponent.shortName, { nameEn: fullName, ...(code ? { bao5Id: code } : {}) });
      if (history?.available) historyByOpponent[opponentId] = round(history.signal, 2);

      const oppShort = String(opponent.shortName).toUpperCase();
      // 优先使用 5 位置真实出场占比加权防守比率；若无位置分布再回退到前/后场两组比率
      let blendedRatio = null;
      if (posShare?.distribution && defense.byPosRatios?.size) {
        const acc = { pts: 0, reb: 0, ast: 0, blk: 0, stl: 0 };
        let wSum = 0;
        for (const [pos, share] of Object.entries(posShare.distribution)) {
          const pRatio = defense.byPosRatios.get(`${oppShort}:${pos}`);
          if (!pRatio || !(share > 0)) continue;
          for (const stat of STAT_KEYS) acc[stat] += Number(pRatio[stat] ?? 1) * share;
          wSum += share;
        }
        if (wSum > 0) {
          blendedRatio = Object.fromEntries(STAT_KEYS.map(stat => [stat, round(acc[stat] / wSum, 3)]));
        }
      }
      if (!blendedRatio) {
        const fallbackRatio = defense.ratios.get(`${oppShort}:${group}`);
        if (fallbackRatio) blendedRatio = Object.fromEntries(STAT_KEYS.map(stat => [stat, round(fallbackRatio[stat], 3)]));
      }
      if (blendedRatio) opponentDefense[opponentId] = blendedRatio;
    }

    return {
      id: String(element.id), name: element.web_name, fullName, code,
      // 统一走本地头像代理，避免外链 cdn.nba.com 在部分网络裂图
      photoUrl: code ? `/api/player-headshot?ids=${encodeURIComponent(code)}` : null,
      team: teamId, position,
      primaryPos: posShare?.primary ?? (group === 1 ? 'G' : 'F'),
      cost: Number(element.now_cost),
      ppg: number(element.points_per_game) / 10,
      form: number(element.form) / 10,
      officialEp: number(element.ep_next) / 10,
      status: element.status ?? 'a',
      chance_of_playing_next_round: element.chance_of_playing_next_round,
      news: element.news ?? '',
      newsAdded: element.news_added ?? null,
      selectedBy: number(element.selected_by_percent),
      minutesTotal: number(element.minutes),
      removed: element.removed === true,
      statAverages: {
        pts: round(shrink('pts')), reb: round(shrink('reb')), ast: round(shrink('ast')),
        blk: round(shrink('blk')), stl: round(shrink('stl')),
        minutes: round((games * (raw?.minutes ?? 0) + SHRINK_K * prior.minutes) / (games + SHRINK_K), 1),
        games: round(games, 1), source: source_,
      },
      recentGames,
      historyByOpponent, opponentDefense,
    };
  });

  const gameweekOf = event => event.name?.match(/Gameweek\s+(\d+)/i)?.[1] ?? String(event.id);
  const events = allEvents.map(event => {
    const games = fixtures.filter(game => Number(game.event) === Number(event.id)).map(game => ({
      id: String(game.id), home: String(game.team_h), away: String(game.team_a), kickoff: game.kickoff_time, finished: game.finished === true,
      dateET: game.kickoff_time ? etDate(game.kickoff_time) : null,
    }));
    return {
      id: Number(event.id), name: event.name, gameweek: gameweekOf(event), deadline: event.deadline_time,
      dates: [...new Set(games.map(game => game.dateET).filter(Boolean))].sort(),
      games,
    };
  });
  const eventDirectory = (source.events ?? []).map(event => ({ id: Number(event.id), name: event.name, gameweek: gameweekOf(event) }));
  const positionRules = Object.fromEntries((source.element_types ?? []).map(type => [String(type.id), {
    name: type.singular_name, squadSelect: Number(type.squad_select), maxPlay: Number(type.squad_max_play), minPlay: Number(type.squad_min_play),
  }]));
  const rulesConfig = source.game_config?.rules ?? {};

  const chips = (source.chips ?? [])
    .filter(chip => chip?.name)
    .map(chip => ({
      name: String(chip.name), number: Number(chip.number ?? 1), type: chip.chip_type ?? null,
      startEvent: Number(chip.start_event), stopEvent: Number(chip.stop_event),
    }));

  return {
    currentEvent, events, eventDirectory, recentTeamDates: recentTeamDatesObj, players, teams, chips,
    benchmarks: buildBenchmarks(fixtures),
    scoring: weights,
    positionPriors: priors,
    calibration: calibration && typeof calibration === 'object' ? calibration : null,
    rules: {
      budget: Number(rulesConfig.squad_total_spend ?? 1000),
      squadSize: Number(rulesConfig.squad_squadsize ?? 10),
      squadPlay: Number(rulesConfig.squad_squadplay ?? 5),
      teamLimit: Number(rulesConfig.squad_team_limit ?? 2),
      squadByPosition: Object.fromEntries(Object.entries(positionRules).map(([id, rule]) => [id, rule.squadSelect])),
      maxPlay: Object.fromEntries(Object.entries(positionRules).map(([id, rule]) => [id, rule.maxPlay])),
      positionRules,
      paidTransferCost: 100,
      freeTransfersPerWeek: 2,
    },
    updatedAt: fixturePayload?.savetime ?? source.events?.find(event => event.id === currentEvent)?.deadline_time ?? new Date().toISOString(),
  };
}
