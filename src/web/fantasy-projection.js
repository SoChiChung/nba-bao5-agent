/**
 * NBA Fantasy 得分预测：分项级投影 + 五位置对位 + 伤病恢复时间轴 + 无偏校准。
 *
 * 纯函数、无 DOM 依赖，浏览器 Worker 与 Node 脚本都可直接 import。
 */

export const STAT_KEYS = ['pts', 'reb', 'ast', 'blk', 'stl'];
const DEFAULT_WEIGHTS = { pts: 1, reb: 1, ast: 2, blk: 3, stl: 3 };
/** 分项对位权重：得分最直接，篮板/助攻次之，抢断盖帽方差最大故最保守。 */
export const MATCHUP_LAMBDA = { pts: 0.18, ast: 0.15, reb: 0.12, blk: 0.10, stl: 0.10 };
export const MODEL_VERSION = '2026.12.fantasy.2';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const number = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

export function statLineFantasy(stats, weights = DEFAULT_WEIGHTS) {
  return STAT_KEYS.reduce((sum, key) => sum + number(stats?.[key]) * number(weights[key], DEFAULT_WEIGHTS[key]), 0);
}

/** 近期衰退权重：0.5^k，最近一场权重最高。 */
const RECENT_DECAY = 0.5;
function decayWeighted(values) {
  let weightSum = 0, total = 0;
  values.forEach((value, index) => {
    const weight = Math.pow(RECENT_DECAY, index);
    weightSum += weight;
    total += weight * value;
  });
  return weightSum ? total / weightSum : 0;
}

const MONTH_INDEX = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * 解析官方 news 中的预期回归日期（如 "Expected back 05 Dec" 或 "Expected back Dec 5"）。
 */
function parseExpectedBackMs(news, referenceMs) {
  const text = String(news ?? '');
  if (!text) return null;
  const m1 = text.match(/expected back\s+(\d{1,2})\s+([a-z]{3})/i);
  const m2 = text.match(/expected back\s+([a-z]{3})\s+(\d{1,2})/i);
  const day = m1 ? Number(m1[1]) : m2 ? Number(m2[2]) : null;
  const monStr = (m1 ? m1[2] : m2 ? m2[1] : '').toLowerCase();
  if (!day || !(monStr in MONTH_INDEX)) return null;
  const ref = new Date(Number.isFinite(referenceMs) ? referenceMs : Date.now());
  let year = ref.getUTCFullYear();
  let candidate = Date.UTC(year, MONTH_INDEX[monStr], day, 0, 0, 0);
  if (candidate < ref.getTime() - 180 * 86_400_000) {
    candidate = Date.UTC(year + 1, MONTH_INDEX[monStr], day, 0, 0, 0);
  }
  return candidate;
}

/**
 * 下一轮即时出场系数（用于单日或立即可用性判断）。
 */
export function availabilityFactor(player) {
  if (player?.removed) return 0;
  const status = String(player?.status ?? 'a').toLowerCase();
  const chance = player?.chance_of_playing_next_round;
  const hasChance = chance != null && Number.isFinite(Number(chance));
  if (status === 's' || status === 'u' || status === 'n') return 0;
  if (status === 'i') {
    if (hasChance && Number(chance) >= 25) return clamp(Number(chance) / 100, 0.25, 0.85);
    return 0;
  }
  if (hasChance && Number(chance) < 25) return 0;
  if (status === 'd') return hasChance ? clamp(Number(chance) / 100, 0.30, 0.75) : 0.50;
  return hasChance ? clamp(Number(chance) / 100, 0.25, 1) : 1;
}

/**
 * 长线规划专用：按比赛日时间轴动态评估伤病恢复概率！
 * 避免把 GTD / 轮休 1 场的球星在未来 30～60 个比赛日里全部当成 0 分而催促贱卖。
 */
export function availabilityForEvent(player, event, anchorMs = Date.now()) {
  if (player?.removed) return { factor: 0, note: '已离队/移除' };
  const status = String(player?.status ?? 'a').toLowerCase();
  const news = String(player?.news ?? '');
  const immediate = availabilityFactor(player);
  if (status === 'a' && immediate >= 0.99 && !news) return { factor: 1, note: '健康可出战' };

  // 永久不可用（离队 / 赛季报销 / 无限期）
  if (status === 'u' || status === 'n' || /season[- ]ending|out for the season|waived|two-way/i.test(news)) {
    return { factor: 0, note: news || '长期缺阵/不可用' };
  }

  const eventMs = Date.parse(event?.deadline ?? event?.games?.[0]?.kickoff ?? '');
  const daysAhead = Number.isFinite(eventMs) && Number.isFinite(anchorMs)
    ? Math.max(0, (eventMs - anchorMs) / 86_400_000)
    : 0;

  // 若官方明确给出了回归日期（如 Expected back 05 Dec）
  const backMs = parseExpectedBackMs(news, anchorMs);
  if (backMs != null && Number.isFinite(eventMs)) {
    if (eventMs < backMs) return { factor: 0, note: `预计休战至 ${new Date(backMs).toISOString().slice(5, 10)}` };
    const daysSinceBack = (eventMs - backMs) / 86_400_000;
    const ramp = daysSinceBack < 3 ? 0.78 : daysSinceBack < 7 ? 0.90 : 0.96;
    return { factor: ramp, note: `预计已复出（恢复期折算 ${Math.round(ramp * 100)}%）` };
  }

  // Day-to-day / Questionable / 短期生病酸痛（status === 'd' 或 news 含短期词）
  const isShortTerm = status === 'd'
    || /day-to-day|questionable|probable|illness|rest|ankle soreness|knee soreness|back soreness|personal/i.test(news);
  if (isShortTerm) {
    if (daysAhead <= 1.8) return { factor: Math.max(0.35, immediate), note: `短期观察（近端折算 ${Math.round(Math.max(0.35, immediate) * 100)}%）` };
    if (daysAhead <= 4.5) {
      const mid = clamp(Math.max(0.45, immediate) + 0.30, 0.65, 0.92);
      return { factor: mid, note: `短期小伤预计逐步恢复（${Math.round(mid * 100)}%）` };
    }
    return { factor: 0.95, note: '远期赛程按大概率康复评估（95%）' };
  }

  // 停赛（status === 's'）：短期停赛一般几场后恢复，除非无限期
  if (status === 's') {
    if (/indefinite/i.test(news) || daysAhead <= 7) return { factor: 0, note: '停赛期' };
    return { factor: 0.85, note: '远期预计解禁' };
  }

  // status === 'i'（明确伤停且无 Expected back 日期、非 GTD）：近 14 天为 0，超长线仅保留极保守先验
  if (status === 'i') {
    if (/indefinite|surgery|fracture|torn|acl|achilles/i.test(news) || daysAhead <= 14) {
      return { factor: 0, note: news || '伤停缺阵' };
    }
    return { factor: 0.35, note: '无明确归期伤停（远期保守折算 35%）' };
  }

  return { factor: immediate, note: news || '常规出战评估' };
}

/** 球员在长线窗口内是否具备纳入候选的价值（只要不是永久报销/离队，短期小伤仍允许保留或评估）。 */
export function isWindowViable(player) {
  if (player?.removed) return false;
  const status = String(player?.status ?? 'a').toLowerCase();
  const news = String(player?.news ?? '');
  if (status === 'u' || status === 'n') return false;
  if (/season[- ]ending|out for the season/i.test(news)) return false;
  if (status === 'i' && !/expected back|day-to-day|questionable/i.test(news) && availabilityFactor(player) <= 0) {
    return false;
  }
  return true;
}

/** 场均分钟过低时按比例下调产出（轮换风险），上限砍 50%。 */
function roleFactor(minutes) {
  if (!(minutes > 0)) return 1;
  if (minutes >= 18) return 1;
  return clamp(1 - ((18 - minutes) / 18) * 0.5, 0.5, 1);
}

/**
 * 建立投影器。data 为 /api/nba-fantasy 的载荷。
 * 返回 { project, forEvent, explain }，内部按 player 对象做缓存。
 */
export function createProjector(data, options = {}) {
  const weights = data?.scoring ?? DEFAULT_WEIGHTS;
  const calibration = options.calibration ?? data?.calibration ?? null;
  const baseCache = new WeakMap();
  const eventCache = new WeakMap();
  const b2bCache = new Map();
  const eventDateCache = new WeakMap();
  const anchorMs = (() => {
    const firstDeadline = Date.parse(data?.events?.[0]?.deadline ?? '');
    return Number.isFinite(firstDeadline) ? Math.min(Date.now(), firstDeadline) : Date.now();
  })();

  // 构建全量球队比赛日集合（合并已完成历史日期 recentTeamDates + 未来赛程 events），彻底修复首日 B2B 漏判
  const allTeamDateSets = new Map();
  for (const [tid, dates] of Object.entries(data?.recentTeamDates ?? {})) {
    allTeamDateSets.set(String(tid), new Set(dates));
  }
  for (const ev of data?.events ?? []) {
    for (const g of ev.games ?? []) {
      const d = g.dateET ?? (ev.dates?.[0] ?? null);
      if (!d) continue;
      for (const tid of [String(g.home), String(g.away)]) {
        if (!allTeamDateSets.has(tid)) allTeamDateSets.set(tid, new Set());
        allTeamDateSets.get(tid).add(d);
      }
    }
  }

  /** 球队在某比赛日的前一自然日是否也比赛（背靠背）。 */
  function previousDayHasGame(teamId, event) {
    const dates = eventDates(event);
    if (!dates.length) return false;
    const team = String(teamId);
    const first = dates[0];
    const previous = new Date(`${first}T12:00:00Z`);
    previous.setUTCDate(previous.getUTCDate() - 1);
    const previousKey = previous.toISOString().slice(0, 10);
    const key = `${team}:${previousKey}`;
    if (b2bCache.has(key)) return b2bCache.get(key);
    const found = Boolean(allTeamDateSets.get(team)?.has(previousKey));
    b2bCache.set(key, found);
    return found;
  }

  function eventDates(event) {
    let dates = eventDateCache.get(event);
    if (dates) return dates;
    dates = Array.isArray(event?.dates) && event.dates.length ? event.dates
      : [...new Set((event?.games ?? []).map(game => game?.dateET).filter(Boolean))].sort();
    eventDateCache.set(event, dates);
    return dates;
  }

  /** 球员的基准场均（无对位、无事件修正、无伤病折算）。 */
  function baseline(player) {
    if (baseCache.has(player)) return baseCache.get(player);
    const averages = player?.statAverages ?? null;
    const minutes = number(averages?.minutes, 0);
    const hasAverages = averages && number(averages.games, 0) > 0;
    const perStat = {};
    if (hasAverages) {
      for (const stat of STAT_KEYS) perStat[stat] = number(averages[stat]);
    }
    const basePoints = hasAverages
      ? statLineFantasy(perStat, weights)
      : Math.max(0, number(player?.ppg));
    const role = roleFactor(minutes);

    // 近期：优先逐场日志（衰退加权），退回官方近 30 天 form。
    const games = Array.isArray(player?.recentGames) ? player.recentGames : [];
    const recentFromLogs = games.length >= 2 ? decayWeighted(games.slice(0, 5).map(game => statLineFantasy(game, weights))) : null;
    const recentFromForm = number(player?.form) > 0 ? number(player.form) : null;
    const recent = recentFromLogs ?? recentFromForm;
    const recentWeight = recentFromLogs != null ? (number(averages?.games, 0) >= 4 ? 0.42 : 0.32) : recent != null ? 0.28 : 0;

    const blended = recentWeight > 0 && recent != null
      ? (1 - recentWeight) * basePoints * role + recentWeight * recent
      : basePoints * role;

    const result = {
      points: Math.max(0, blended), basePoints, role, recent, recentWeight,
      perStat: hasAverages ? perStat : null,
      minutes,
      source: averages?.source ?? 'position-prior',
    };
    baseCache.set(player, result);
    return result;
  }

  /** 分项对位系数（基于 5 位置真实出场分布加权），并做 ±25% 硬封顶。 */
  function matchupMultiplier(player, event) {
    const opponents = new Map();
    for (const game of event?.games ?? []) {
      opponents.set(String(game.home), String(game.away));
      opponents.set(String(game.away), String(game.home));
    }
    const opponentId = opponents.get(String(player.team));
    if (!opponentId) return { value: null, detail: null, opponentId: null };
    const base = baseline(player);
    const ratio = player.opponentDefense?.[opponentId] ?? null;
    const history = number(player.historyByOpponent?.[opponentId], 0);
    const games = number(player.statAverages?.games, 0);
    const confidence = clamp(games / 20, 0.35, 1);

    let aggregate = 1;
    const detail = { history, ratio: ratio ?? null };
    if (ratio && base.perStat) {
      let weighted = 0, weightSum = 0;
      for (const stat of STAT_KEYS) {
        const weight = number(weights[stat], 1) * base.perStat[stat];
        const lambda = MATCHUP_LAMBDA[stat];
        const multiplier = 1 + lambda * (number(ratio[stat], 1) - 1) * confidence;
        weighted += weight * multiplier;
        weightSum += weight;
        detail[stat] = Number(multiplier.toFixed(4));
      }
      if (weightSum > 0) aggregate = weighted / weightSum;
    }
    aggregate *= 1 + clamp(history, -1, 1) * 0.10;
    return { value: clamp(aggregate, 0.75, 1.25), opponentId, detail: { ...detail, aggregate: Number(aggregate.toFixed(4)) } };
  }

  function calibrationFactor(player) {
    if (!calibration) return 1;
    const group = String(number(player.position, 1) === 1 ? 1 : 2);
    const tier = number(player.selectedBy, 0) >= 10 ? 'top' : 'rest';
    const candidate = calibration.groups?.[group]?.[tier] ?? calibration.groups?.[group]?.all ?? calibration.global ?? 1;
    return clamp(number(candidate, 1), 0.75, 1.25);
  }

  function project(player) {
    const base = baseline(player);
    const availability = availabilityFactor(player);
    const calib = calibrationFactor(player);
    const rawPoints = Math.max(0, base.points * availability);
    return {
      points: Math.max(0, rawPoints * calib),
      rawPoints,
      healthyPoints: Math.max(0, base.points * calib),
      availability, calibration: calib,
      base: base.points, minutes: base.minutes, source: base.source,
      recent: base.recent, recentWeight: base.recentWeight,
      perStat: base.perStat,
    };
  }

  function forEvent(player, event) {
    let byEvent = eventCache.get(player);
    if (!byEvent) { byEvent = new WeakMap(); eventCache.set(player, byEvent); }
    const cached = byEvent.get(event);
    if (cached != null) return cached;
    const base = baseline(player);
    const calib = calibrationFactor(player);
    const availInfo = availabilityForEvent(player, event, anchorMs);
    const matchup = matchupMultiplier(player, event);
    const b2b = previousDayHasGame(player.team, event) ? 0.95 : 1;
    // rawPoints 不乘 calibration，专门供 record-predictions / evaluate-predictions 做无偏单层校准
    const rawPoints = Math.max(0, base.points * availInfo.factor * (matchup.value ?? 1) * b2b);
    const value = Math.max(0, rawPoints * calib);
    const result = {
      points: value,
      rawPoints,
      base: base.points,
      minutes: base.minutes,
      source: base.source,
      recent: base.recent,
      recentWeight: base.recentWeight,
      perStat: base.perStat,
      availability: availInfo.factor,
      availabilityNote: availInfo.note,
      calibration: calib,
      matchup: matchup.value ?? 1,
      opponentId: matchup.opponentId,
      matchupDetail: matchup.detail,
      backToBack: b2b,
    };
    byEvent.set(event, result);
    return result;
  }

  /** 面向前端的解释块：告诉用户「为什么是他」。 */
  function explain(player, event = null) {
    const projection = event ? forEvent(player, event) : project(player);
    return {
      points: Number(projection.points.toFixed(1)),
      rawPoints: Number((projection.rawPoints ?? projection.points).toFixed(1)),
      base: Number(projection.base.toFixed(1)),
      minutes: Number(projection.minutes.toFixed(1)),
      availability: Number(projection.availability.toFixed(2)),
      availabilityNote: projection.availabilityNote ?? (player?.news || '常规出战评估'),
      calibration: Number(projection.calibration.toFixed(3)),
      matchup: Number((projection.matchup ?? 1).toFixed(3)),
      matchupDetail: projection.matchupDetail ?? null,
      opponentId: projection.opponentId ?? null,
      backToBack: projection.backToBack ?? 1,
      recent: projection.recent == null ? null : Number(projection.recent.toFixed(1)),
      recentWeight: projection.recentWeight,
      source: projection.source,
      primaryPos: player?.primaryPos ?? null,
      perStat: projection.perStat ? Object.fromEntries(STAT_KEYS.map(stat => [stat, Number(projection.perStat[stat].toFixed(2))])) : null,
    };
  }

  return { project, forEvent, explain, weights, modelVersion: MODEL_VERSION };
}
