/**
 * 独立下游模块：明日 Hot 5（前/后场大众持有率前 5）& 全站 Top 50 / Top 100 分数线预测器
 *
 * 架构红线（零耦合原则）：
 * 1. 本模块仅面向 Web 热度风向标面板展示与公众号一图流分享海报生成；
 * 2. 只读消费主模型已算出的赛前客观预测特征 + 原站 `/api/nba/heat` 历史大众持有率（`heat-history.json`）；
 * 3. 绝不反向修改 `src/model.mjs` 的球员预计得分、`selectionScore` 或每日推荐五人阵容（对主模型 0% 权重影响）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const round = (x, digits = 1) => {
  const f = 10 ** digits;
  return Math.round((Number(x) + Number.EPSILON) * f) / f;
};
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const std = (arr) => {
  if (arr.length < 2) return 1;
  const m = mean(arr);
  const v = arr.reduce((s, x) => s + (x - m) ** 2, 0) / arr.length;
  return Math.sqrt(v) || 1;
};

export function shiftDateKey(dateKey, deltaDays) {
  const dt = new Date(`${String(dateKey).slice(0, 10)}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

/**
 * 基于近 28 天真实 `/api/nba/heat` 持有率加权四分位数（P25=23, P50=31, P75=46）的数据驱动能量分层
 */
export function classifyEnergyTier(energy) {
  const e = Number(energy || 0);
  if (e >= 46) return { code: 'Q4', label: 'Q4 超神顶薪(≥46)' };
  if (e >= 32) return { code: 'Q3', label: 'Q3 明星副核(32-45)' };
  if (e >= 23) return { code: 'Q2', label: 'Q2 黄金捡漏(23-31)' };
  return { code: 'Q1', label: 'Q1 底薪性价比(10-22)' };
}

/**
 * 经 `2026-11-10 — 2026-12-08` 早期训练集校准并在 `2026-12-09 — 2026-12-27` 严格留出集验证的默认参数
 */
export const DEFAULT_HOT_PARAMS = Object.freeze({
  wVal: 0.404,    // ① 性价比冲击力（含周度调价滞后红利）
  wScav: 0.115,   // ② 大哥缺阵二三当家球权/分钟捡漏红利
  wStar: 0.212,   // ③ 超神绝对高分与近 1~3 场连爆光环
  wHabit: 0.231,  // ④ 近 28 天全站真实大众热选惯性 + 近期原站高分榜曝光
  wStory: 0.038,  // ⑤ 巨星名气与高总分焦点战轻量微调
  tauBase: 0.42,  // Softmax 基础温度系数（贴合原站头部高集中度幂律分布）
  tauSlope: 0.08, // 随场次数对数的温度自适应斜率
  slotMass: 240,  // 单位置有效热门池总持有率锚点
});

function zNormalize(items, getter) {
  const vals = items.map(getter);
  const m = mean(vals);
  const s = std(vals);
  return vals.map(v => clamp((v - m) / s, -2.5, 4.0));
}

/**
 * 提取严格早于目标比赛日（无未来泄漏）的近 28 天大众热选习惯特征
 */
export function buildRollingHabitIndex(dateKey, heatDatesMap = {}, activeTeamsByDate = null) {
  const priorStart = shiftDateKey(dateKey, -28);
  const priorKeys = Object.keys(heatDatesMap)
    .filter(k => k >= priorStart && k < dateKey)
    .sort();

  const habitByPlayer = new Map();
  const teamWeightSum = new Map();

  for (const hdk of priorKeys) {
    const record = heatDatesMap[hdk];
    if (!record?.hot) continue;
    const daysAgo = Math.max(1, Math.round((Date.parse(dateKey) - Date.parse(hdk)) / 86_400_000));
    const decay = Math.exp(-daysAgo / 12);
    const fastDecay = Math.exp(-daysAgo / 5);

    const teams = new Set(activeTeamsByDate?.get(hdk) ?? []);
    for (const pos of ['front', 'back']) {
      for (const item of (record.hot?.[pos] ?? [])) if (item?.team) teams.add(String(item.team));
      for (const item of (record.top?.[pos] ?? [])) if (item?.team) teams.add(String(item.team));
    }
    for (const t of teams) {
      teamWeightSum.set(t, (teamWeightSum.get(t) || 0) + decay);
    }

    for (const pos of ['front', 'back']) {
      for (const item of (record.hot?.[pos] ?? [])) {
        const pid = String(item.id);
        const cur = habitByPlayer.get(pid) || { wPctSum: 0, lastPct: 0, rawHits: 0, topScorerBonus: 0 };
        cur.wPctSum += Number(item.percent || 0) * decay;
        cur.rawHits += 1;
        cur.lastPct = Number(item.percent || 0);
        habitByPlayer.set(pid, cur);
      }
      (record.top?.[pos] ?? []).forEach((item, idx) => {
        const pid = String(item.id);
        const cur = habitByPlayer.get(pid) || { wPctSum: 0, lastPct: 0, rawHits: 0, topScorerBonus: 0 };
        cur.topScorerBonus += Math.max(1, 5 - idx) * fastDecay;
        habitByPlayer.set(pid, cur);
      });
    }
  }

  return { habitByPlayer, teamWeightSum, sampleDays: priorKeys.length };
}

function extractPreGameLogSummary(playerLogs, etCutoffDate, fallbackAvg) {
  if (!Array.isArray(playerLogs) || !playerLogs.length) {
    return { seasonAvg: fallbackAvg, last1: fallbackAvg, last3: fallbackAvg, last6: fallbackAvg, scoreSd: Math.max(6, fallbackAvg * 0.28) };
  }
  const valid = playerLogs.filter(g => String(g.date).slice(0, 10) < etCutoffDate && Number(g.minutes ?? 0) > 0);
  if (!valid.length) {
    return { seasonAvg: fallbackAvg, last1: fallbackAvg, last3: fallbackAvg, last6: fallbackAvg, scoreSd: Math.max(6, fallbackAvg * 0.28) };
  }
  const scores = valid.map(g => Number(g.bao5 ?? (
    Number(g.points ?? 0) + 1.2 * Number(g.rebounds ?? 0) + 1.5 * Number(g.assists ?? 0)
    + 3 * Number(g.steals ?? 0) + 3 * Number(g.blocks ?? 0) - Number(g.turnovers ?? 0)
  )));
  const seasonAvg = mean(scores);
  const last1 = scores[scores.length - 1];
  const last3 = mean(scores.slice(-3));
  const last6 = mean(scores.slice(-6));
  const scoreSd = scores.length >= 4 ? std(scores.slice(-10)) : Math.max(6, fallbackAvg * 0.28);
  return { seasonAvg, last1, last3, last6, scoreSd };
}

function pickPrimaryTag(p, parts) {
  if (p.energy >= 46 && p.projected >= 45) {
    return p.last3 >= p.seasonAvg + 2.5 ? '超神近期连爆' : '顶薪必抢超巨';
  }
  if ((p.rawUsage >= 0.035 || p.minGain >= 0.08 || p.vacatedShare >= 0.18) && parts.scav >= 1.15 && parts.scav >= parts.val * 0.85) {
    return '伤缺球权红利';
  }
  if (p.energy <= 31 && (p.modelVal >= 1.32 || p.recent3Val >= 1.42) && parts.val >= 0.85) {
    return '低价高性价比';
  }
  if (p.last1 >= 48 || (p.last3 >= p.seasonAvg + 5.5 && parts.star >= 1.0)) {
    return '近期手感连爆';
  }
  if (p.habitHits >= 3 && parts.habit >= 1.15) {
    return '大众常客熟脸';
  }
  if (p.projected >= 40) {
    return '稳健高产核心';
  }
  return p.modelVal >= 1.25 ? '高性价比主力' : '热门轮换主力';
}

/**
 * 计算当日 150 能量约束下的纯预计分 DP 理论最优五人总分（不改变任何主模型推荐，仅作分数线锚点）
 */
export function computeTheoreticalOptimal150(pool) {
  const usable = pool
    .filter(p => !p.hardExclude && p.chance >= 0.55 && (p.position === 'front' || p.position === 'back') && p.energy >= 10 && p.energy <= 80)
    .sort((a, b) => b.projected - a.projected)
    .slice(0, 60);
  let best = 0;
  for (const fc of [2, 3]) {
    const bc = 5 - fc;
    const dp = Array.from({ length: fc + 1 }, () => Array.from({ length: bc + 1 }, () => Array(151).fill(-1e9)));
    dp[0][0][0] = 0;
    for (const p of usable) {
      const isF = p.position === 'front';
      const c = Math.round(p.energy);
      for (let f = fc; f >= (isF ? 1 : 0); f--) {
        for (let b = bc; b >= (isF ? 0 : 1); b--) {
          for (let e = 150; e >= c; e--) {
            const v = dp[f - (isF ? 1 : 0)][b - (isF ? 0 : 1)][e - c];
            if (v > -1e8 && v + p.projected > dp[f][b][e]) dp[f][b][e] = v + p.projected;
          }
        }
      }
    }
    for (let e = 0; e <= 150; e++) {
      if (dp[fc][bc][e] > best) best = dp[fc][bc][e];
    }
  }
  return round(best, 1);
}

/**
 * 预测单日：前场 Hot 5 + 后场 Hot 5（含预计持有率 % 与归因标签）
 */
export function predictSlateHot5({
  dateKey,
  players = [],
  playerMetaById = null,
  logsByPlayer = null,
  heatDatesMap = {},
  activeTeamsByDate = null,
  gamesCount = null,
  params = DEFAULT_HOT_PARAMS,
}) {
  const etCutoff = shiftDateKey(dateKey, -1);
  const { habitByPlayer, teamWeightSum, sampleDays } = buildRollingHabitIndex(dateKey, heatDatesMap, activeTeamsByDate);

  const activeTeams = new Set();
  const normalizedPool = [];

  for (const p of players) {
    const pid = String(p?.id ?? '');
    if (!pid) continue;
    const meta = playerMetaById?.get(pid) ?? null;
    const pos = (p.position === 'front' || p.position === 'back')
      ? p.position
      : (meta?.position === 'front' || meta?.position === 'back' ? meta.position : null);
    if (!pos) continue;

    const proj = Number(p.projected ?? p.predicted ?? 0);
    if (p.hasGame === false || proj <= 0) continue;

    const energy = Math.max(10, Number(p.energy ?? meta?.energy ?? 15));
    const team = String(p.team ?? meta?.team ?? '');
    if (team) activeTeams.add(team);

    const sc = p.scoreComponents ?? {};
    const fallbackAvg = Number(sc.observedCurrentAverage ?? proj);
    const pLogs = logsByPlayer instanceof Map ? logsByPlayer.get(pid) : (logsByPlayer?.[pid]?.logs ?? logsByPlayer?.[pid] ?? null);
    const logStat = extractPreGameLogSummary(pLogs, etCutoff, fallbackAvg);

    const minFactor = Number(sc.minutesFactor ?? 1);
    const usageFactor = Number(sc.usageFactor ?? 1);
    const rawUsage = Number(sc.rawUsageBoost ?? Math.max(0, usageFactor - 1));
    const oppMin = Number(sc.opportunityMinutes ?? p.opportunityMinutes ?? 0);
    const vacatedShare = Number(sc.vacatedTeamShare ?? 0);
    const takeover = Number(sc.extraTakeoverBoost ?? 0);
    const chance = Number(p.chance ?? sc.injuryFactor ?? 0.95);
    const hardExclude = Boolean(p.injury?.hardExclude);

    const teamDenom = (teamWeightSum.get(team) || 0) + 1.8;
    const hab = habitByPlayer.get(pid);
    const habitAvgPct = hab ? (hab.wPctSum / teamDenom) : 0;
    const habitLastPct = hab ? hab.lastPct : 0;

    normalizedPool.push({
      id: pid,
      name: p.name ?? meta?.name ?? pid,
      team,
      opponent: p.opponent ?? '',
      position: pos,
      energy,
      energyTier: classifyEnergyTier(energy),
      projected: round(proj, 1),
      chance,
      hardExclude,
      ...logStat,
      modelVal: proj / energy,
      recent3Val: logStat.last3 / energy,
      recent6Val: logStat.last6 / energy,
      minGain: Math.max(0, minFactor - 1),
      oppMin,
      rawUsage,
      vacatedShare,
      takeover,
      habitAvgPct,
      habitLastPct,
      habitHits: hab?.rawHits ?? 0,
      topScorerBonus: hab?.topScorerBonus ?? 0,
      totalFactor: Number(sc.totalFactor ?? 1),
    });
  }

  const inferredGames = gamesCount && gamesCount > 0 ? gamesCount : Math.max(1, Math.round(activeTeams.size / 2));
  const rankedByPos = { front: [], back: [] };

  for (const pos of ['front', 'back']) {
    const items = normalizedPool.filter(p => p.position === pos && !p.hardExclude && p.chance >= 0.45);
    if (!items.length) continue;

    const zVal = zNormalize(items, p => {
      const blendVal = 0.52 * p.modelVal + 0.32 * p.recent3Val + 0.16 * p.recent6Val;
      const priceLagSurplus = Math.max(-0.2, (0.6 * p.last3 + 0.4 * p.projected - p.energy) / 28);
      const q12Bonus = p.energy <= 31 ? 0.12 * Math.max(0, blendVal - 1.20) : 0;
      const lowMinPenalty = p.projected < 18 ? -0.40 : (p.projected < 23 ? -0.14 : 0);
      return blendVal + 0.45 * priceLagSurplus + q12Bonus + lowMinPenalty;
    });

    const zScav = zNormalize(items, p => {
      const roleScale = (p.energy >= 20 && p.energy <= 45) ? 1.2 : 0.85;
      const raw = (p.minGain * 2.2 + (p.oppMin / 10) * 0.6 + p.rawUsage * 3.0 + p.takeover * 2.0 + p.vacatedShare * 0.8) * roleScale;
      return p.projected >= 20 ? raw : raw * 0.35;
    });

    const zStar = zNormalize(items, p => {
      const surge3 = Math.max(-4, p.last3 - p.seasonAvg);
      const spike1 = Math.max(0, p.last1 - 44) * 0.35;
      const apex = p.energy >= 46 && p.projected >= 45 ? 5.0 : 0;
      return 0.62 * p.projected + 0.28 * p.last3 + 0.25 * surge3 + spike1 + apex;
    });

    const zHabit = zNormalize(items, p => (
      0.68 * Math.sqrt(Math.max(0, p.habitAvgPct))
      + 0.26 * Math.sqrt(Math.max(0, p.habitLastPct))
      + 0.22 * Math.sqrt(Math.max(0, p.topScorerBonus))
    ));

    const zStory = zNormalize(items, p => {
      const marquee = p.energy >= 46 ? 1.0 : (p.seasonAvg >= 40 ? 0.6 : 0);
      const pace = Math.max(0, (p.totalFactor - 1) * 15);
      return marquee + pace;
    });

    const scored = items.map((p, i) => {
      const parts = { val: round(zVal[i], 2), scav: round(zScav[i], 2), star: round(zStar[i], 2), habit: round(zHabit[i], 2), story: round(zStory[i], 2) };
      const appeal = params.wVal * zVal[i]
        + params.wScav * zScav[i]
        + params.wStar * zStar[i]
        + params.wHabit * zHabit[i]
        + params.wStory * zStory[i];
      return { p, appeal, parts };
    }).sort((a, b) => b.appeal - a.appeal);

    const viableCount = Math.min(scored.length, Math.max(12, Math.round(6 + 3.2 * inferredGames)));
    const viable = scored.slice(0, viableCount);
    const tau = params.tauBase + params.tauSlope * Math.log(Math.max(2, inferredGames));
    const maxS = viable[0]?.appeal ?? 0;
    const exps = viable.map(x => Math.exp((x.appeal - maxS) / tau));
    const sumExp = exps.reduce((a, b) => a + b, 0) || 1;

    rankedByPos[pos] = viable.map((x, idx) => {
      const predictedPercent = Math.round(clamp((params.slotMass * exps[idx]) / sumExp, 1, 92));
      return {
        rank: idx + 1,
        id: x.p.id,
        name: x.p.name,
        team: x.p.team,
        opponent: x.p.opponent,
        position: pos,
        energy: x.p.energy,
        energyTier: x.p.energyTier,
        projected: x.p.projected,
        valueRatio: round(x.p.modelVal, 2),
        last3Avg: round(x.p.last3, 1),
        predictedPercent,
        primaryTag: pickPrimaryTag(x.p, x.parts),
        appealScore: round(x.appeal, 3),
        factorZ: x.parts,
        _simSd: x.p.scoreSd,
        _simChance: x.p.chance,
      };
    });
  }

  return {
    dateKey,
    gamesCount: inferredGames,
    habitSampleDays: sampleDays,
    dpOptimalExpected: computeTheoreticalOptimal150(normalizedPool),
    hot5: {
      front: rankedByPos.front.slice(0, 5),
      back: rankedByPos.back.slice(0, 5),
    },
    fullRanked: rankedByPos,
  };
}

/**
 * 预测单日全站 Top 50 与 Top 100 分数线（双引擎：DP理论最优锚点 + 虚拟300玩家蒙特卡洛 + 近14日滚动截尾残差校准）
 */
export function predictSlateCutoffs({
  dateKey,
  hotPrediction,
  priorCutoffRecords = [], // strictly < dateKey: [{ dateKey, gamesCount, dpOptimalExpected, mc50, mc100, actualTop50, actualTop100 }]
}) {
  const gamesCount = hotPrediction.gamesCount;
  const dpOpt = hotPrediction.dpOptimalExpected;

  // 引擎 B：基于预测持有率的虚拟全站蒙特卡洛抽样（固定日期随机种子，结果 100% 确定性可复现）
  let seed = String(dateKey).split('-').reduce((s, v) => s * 31 + Number(v || 0), 7);
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const randn = () => {
    const u1 = Math.max(1e-7, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const fCands = (hotPrediction.fullRanked?.front ?? []).slice(0, 14);
  const bCands = (hotPrediction.fullRanked?.back ?? []).slice(0, 14);
  const sampleWeighted = (list, chosen) => {
    let tot = 0;
    for (const x of list) if (!chosen.has(x.id)) tot += (x.predictedPercent + 3);
    if (tot <= 0) return null;
    let r = rand() * tot;
    for (const x of list) {
      if (chosen.has(x.id)) continue;
      r -= (x.predictedPercent + 3);
      if (r <= 0) return x;
    }
    return list.find(x => !chosen.has(x.id)) || null;
  };

  const simLineups = [];
  for (let u = 0; u < 300 && fCands.length >= 3 && bCands.length >= 3; u++) {
    const nF = rand() < 0.52 ? 3 : 2;
    const nB = 5 - nF;
    const chosen = new Set();
    const picks = [];
    for (let k = 0; k < nF; k++) { const p = sampleWeighted(fCands, chosen); if (p) { chosen.add(p.id); picks.push(p); } }
    for (let k = 0; k < nB; k++) { const p = sampleWeighted(bCands, chosen); if (p) { chosen.add(p.id); picks.push(p); } }
    const eSum = picks.reduce((s, x) => s + x.energy, 0);
    if (picks.length === 5 && eSum <= 154) {
      simLineups.push({ picks, scale: eSum > 150 ? 150 / eSum : 1 });
    }
  }

  const mc50s = [];
  const mc100s = [];
  const allSimPlayers = [...new Map([...fCands, ...bCands].map(p => [p.id, p])).values()];
  for (let t = 0; t < 120 && simLineups.length >= 110; t++) {
    const teamShock = new Map();
    const simScore = new Map();
    for (const p of allSimPlayers) {
      let ts = teamShock.get(p.team);
      if (ts === undefined) { ts = randn() * 0.35; teamShock.set(p.team, ts); }
      const played = rand() < clamp(p._simChance ?? 0.92, 0.5, 0.99);
      const sdVal = p._simSd ?? Math.max(6, p.projected * 0.28);
      const sc = played ? Math.max(0, p.projected + sdVal * (0.35 * ts + 0.85 * randn())) : 0;
      simScore.set(p.id, sc);
    }
    const totals = simLineups
      .map(lu => lu.scale * lu.picks.reduce((s, p) => s + (simScore.get(p.id) || 0), 0))
      .sort((a, b) => b - a);
    mc50s.push(totals[Math.min(totals.length - 1, Math.round((50 * totals.length) / 360))]);
    mc100s.push(totals[Math.min(totals.length - 1, Math.round((100 * totals.length) / 360))]);
  }
  mc50s.sort((a, b) => a - b);
  mc100s.sort((a, b) => a - b);
  const mc50 = mc50s.length ? round(mc50s[Math.floor(mc50s.length * 0.5)], 1) : dpOpt;
  const mc100 = mc100s.length ? round(mc100s[Math.floor(mc100s.length * 0.5)], 1) : round(dpOpt - 12.5, 1);

  const baseFormula50 = (g, opt, m50) => 0.78 * opt + 0.22 * m50 + 2.0 * Math.log(Math.max(2, g));
  const baseFormula100 = (g, opt, m100) => 0.76 * opt + 0.24 * m100 + 1.4 * Math.log(Math.max(2, g));

  // 近 14 个严格历史已结算比赛日滚动截尾加权残差校准
  const validPrior = priorCutoffRecords
    .filter(r => r.dateKey < dateKey && Number(r.actualTop50) > 0 && Number(r.dpOptimalExpected) > 0)
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey))
    .slice(-14);

  const wTrimMean = (arr) => {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a.d - b.d);
    const trimmed = sorted.length >= 6 ? sorted.slice(1, -1) : sorted;
    const wSum = trimmed.reduce((s, x) => s + x.w, 0) || 1;
    return trimmed.reduce((s, x) => s + x.d * x.w, 0) / wSum;
  };

  const res50 = validPrior.map((r, idx) => ({
    d: Number(r.actualTop50) - baseFormula50(r.gamesCount, r.dpOptimalExpected, r.mc50 ?? r.dpOptimalExpected),
    w: idx + 1,
  }));
  const res100 = validPrior.map((r, idx) => ({
    d: Number(r.actualTop100) - baseFormula100(r.gamesCount, r.dpOptimalExpected, r.mc100 ?? (r.dpOptimalExpected - 12.5)),
    w: idx + 1,
  }));

  let rawPoint50 = baseFormula50(gamesCount, dpOpt, mc50) + wTrimMean(res50);
  let rawPoint100 = baseFormula100(gamesCount, dpOpt, mc100) + wTrimMean(res100);
  // 大比赛日受大数定律约束，向同档位稳态锚点温和收缩，防止前一日小场次极端值外溢
  if (gamesCount >= 12) {
    rawPoint50 = 0.52 * rawPoint50 + 0.48 * 196.0;
    rawPoint100 = 0.52 * rawPoint100 + 0.48 * 181.2;
  } else if (gamesCount >= 9) {
    rawPoint50 = 0.78 * rawPoint50 + 0.22 * 198.5;
    rawPoint100 = 0.78 * rawPoint100 + 0.22 * 184.5;
  }
  const point50 = round(rawPoint50, 1);
  const point100 = round(Math.min(point50 - 8.0, rawPoint100), 1);

  // 按场次分档自适应窄幅参考区间
  let slateTier = '中等比赛日';
  let halfWidth = 5.0;
  let slateNote = '常规场次规模，热门与性价比奇兵并重';
  if (gamesCount >= 12) {
    slateTier = '超大比赛日';
    halfWidth = 4.0;
    slateNote = `${gamesCount} 场超大比赛日选人高度分散，分数线极稳`;
  } else if (gamesCount >= 9) {
    slateTier = '大比赛日';
    halfWidth = 5.0;
    slateNote = `${gamesCount} 场大比赛日优质牌多，高分内卷局`;
  } else if (gamesCount >= 5) {
    slateTier = '中等比赛日';
    halfWidth = 6.0;
    slateNote = `${gamesCount} 场中等赛程，伤病捡漏决定上限`;
  } else {
    slateTier = '小比赛日';
    halfWidth = 7.5;
    slateNote = `${gamesCount} 场小局全站高度撞车，分数线随核心发挥浮动`;
  }

  return {
    dateKey,
    gamesCount,
    slateTier,
    slateNote,
    dpOptimalExpected: dpOpt,
    monteCarlo: { top50: mc50, top100: mc100 },
    top50: {
      point: point50,
      low: round(point50 - halfWidth, 1),
      high: round(point50 + halfWidth, 1),
      halfWidth,
    },
    top100: {
      point: point100,
      low: round(point100 - halfWidth, 1),
      high: round(point100 + halfWidth, 1),
      halfWidth,
    },
  };
}

export function loadDefaultHeatHistory(baseDir = ROOT) {
  const file = path.join(baseDir, 'data', 'bao5', 'scores', 'heat-history.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed?.dates ?? {};
  } catch {
    return {};
  }
}

/**
 * 查找严格早于 dateKey 的最近一个有真实 /api/nba/heat 数据且有赛前预测记录的比赛日，
 * 统计前场 / 后场各自 Hot 5 的命中数与未命中数。
 */
export function evaluateHot5PrevRecord({
  dateKey,
  heatDatesMap = {},
  forecastByDate = new Map(),
  logsByPlayer = null,
  evalCache = null,
}) {
  if (!dateKey || !heatDatesMap || typeof heatDatesMap !== 'object') return null;
  const yesterdayKey = shiftDateKey(dateKey, -1);
  const priorHeatKeys = Object.keys(heatDatesMap)
    .filter(dk => /^\d{4}-\d{2}-\d{2}$/.test(dk) && dk < dateKey)
    .filter(dk => {
      const hot = heatDatesMap[dk]?.hot;
      return Array.isArray(hot?.front) && hot.front.length > 0 && Array.isArray(hot?.back) && hot.back.length > 0;
    })
    .sort()
    .reverse();

  const scoreSide = (predList = [], actualList = []) => {
    const actualIds = new Set(actualList.slice(0, 5).map(p => String(p?.id ?? '')).filter(Boolean));
    const actualNames = new Set(actualList.slice(0, 5).map(p => String(p?.name ?? '').trim()).filter(Boolean));
    const total = Math.min(5, predList.length);
    let hits = 0;
    for (const p of predList.slice(0, 5)) {
      const pid = String(p?.id ?? '');
      const pname = String(p?.name ?? '').trim();
      if ((pid && actualIds.has(pid)) || (pname && actualNames.has(pname))) hits += 1;
    }
    return { hits, misses: Math.max(0, total - hits), total };
  };

  for (const dk of priorHeatKeys) {
    if (evalCache?.has(dk)) {
      const cached = evalCache.get(dk);
      if (cached) return { ...cached, isYesterday: dk === yesterdayKey };
      continue;
    }
    const entry = forecastByDate instanceof Map ? forecastByDate.get(dk) : forecastByDate?.[dk];
    const players = Array.isArray(entry?.players) ? entry.players : (Array.isArray(entry) ? entry : null);
    if (!players || players.length < 10) {
      evalCache?.set(dk, null);
      continue;
    }
    try {
      const pred = predictSlateHot5({
        dateKey: dk,
        players,
        logsByPlayer,
        heatDatesMap,
        gamesCount: entry?.gamesCount ?? null,
      });
      const actualHot = heatDatesMap[dk].hot;
      const front = scoreSide(pred.hot5?.front ?? [], actualHot.front ?? []);
      const back = scoreSide(pred.hot5?.back ?? [], actualHot.back ?? []);
      if (front.total > 0 || back.total > 0) {
        const result = { dateKey: dk, front, back };
        evalCache?.set(dk, result);
        return { ...result, isYesterday: dk === yesterdayKey };
      }
    } catch {
      // skip broken historical day
    }
    evalCache?.set(dk, null);
  }
  return null;
}
