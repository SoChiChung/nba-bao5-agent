import { createProjector, availabilityFactor, isWindowViable, statLineFantasy, MODEL_VERSION } from './fantasy-projection.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;

/**
 * 四套真正差异化的排序与规划口径：
 * score  = 得分优先（默认）：净得分主导，允许高回报付费换人与 2-for-2 一降一升凑超巨
 * steady = 稳健排满：排满 5 人天数第一，0 付费换人
 * games  = 赛程拉满：总首发人次第一，优先吃满每周 4-5 场高密度赛程球队
 * budget = 保值机动：净得分与留足机动资金兼顾，强力保护已涨价锁价核心不轻易卖出
 */
const MODE_ORDER = {
  score: ['netPoints', 'points', 'fullDays', 'budget', 'appearances'],
  steady: ['fullDays', 'netPoints', 'points', 'fullSlots', 'budget'],
  games: ['appearances', 'fullDays', 'netPoints', 'budget'],
  budget: ['budgetUtility', 'netPoints', 'budget', 'fullDays', 'appearances'],
};

const DEFAULT_FT_THRESHOLD = 1.5;
const DEFAULT_PAID_THRESHOLD = 110;
const PAVING_MIN_GAIN = 0.5;
const PACKAGE_EXTRA_EDGE = 2.0;
const COVER_LOSS_LIMIT = 12;
const DEFAULT_PAID_LIMIT = 2;
const FREE_TRANSFERS_PER_WEEK = 2;
const MAX_PAID_TRANSFERS_PER_WEEK = 5;
const ALLSTAR_MIN_GAIN = 20;
const MAX_ALLSTAR_CANDIDATES = 3;
const MAX_WILDCARD_CANDIDATES = 3;
const MIN_STARTERS_SAFE_LINE = 3;
const MAX_SPECIFIED_PLAYERS = 3;
const MAX_FUTURE_EVENTS = 60;

function eventLabel(event) {
  return String(event?.name ?? '').replace('Gameweek ', 'GW').replace(' - Day ', '.');
}

let projector = null;
const baseProjectionCache = new WeakMap();
const healthyProjectionCache = new WeakMap();
const eventProjectionCache = new WeakMap();
const eventOpponentCache = new WeakMap();

/** 长线窗口可用性：短期小伤/GTD 球员保留在候选与阵容中，按比赛日恢复曲线动态评估；仅长期报销/移除者剔除。 */
function isAvailable(player) {
  return isWindowViable(player);
}

function playerProjection(player) {
  const cached = baseProjectionCache.get(player);
  if (cached != null) return cached;
  const proj = projector ? projector.project(player) : null;
  const value = proj ? proj.points : Math.max(0, number(player?.ppg));
  baseProjectionCache.set(player, value);
  return value;
}

/** 球员健康态基准分（防止今天轮休 1 场的超巨因即时 availability=0 而掉出长线候选池）。 */
function playerHealthyProjection(player) {
  const cached = healthyProjectionCache.get(player);
  if (cached != null) return cached;
  const proj = projector ? projector.project(player) : null;
  const value = proj ? Math.max(proj.points, proj.healthyPoints ?? 0) : Math.max(0, number(player?.ppg));
  healthyProjectionCache.set(player, value);
  return value;
}

function eventOpponents(event) {
  const cached = eventOpponentCache.get(event);
  if (cached) return cached;
  const opponents = new Map();
  for (const game of event.games ?? []) {
    opponents.set(String(game.home), String(game.away));
    opponents.set(String(game.away), String(game.home));
  }
  eventOpponentCache.set(event, opponents);
  return opponents;
}

function playerProjectionForEvent(player, event) {
  let byEvent = eventProjectionCache.get(player);
  if (!byEvent) { byEvent = new WeakMap(); eventProjectionCache.set(player, byEvent); }
  const cached = byEvent.get(event);
  if (cached != null) return cached;
  const projection = projector ? projector.forEvent(player, event).points : playerProjection(player);
  const value = Math.max(0, projection);
  byEvent.set(event, value);
  return value;
}

function activeBuckets(roster, event) {
  const opponents = eventOpponents(event);
  const front = [], back = [];
  for (const player of roster) {
    if (!opponents.has(String(player.team))) continue;
    if (!isAvailable(player)) continue;
    const projected = playerProjectionForEvent(player, event);
    if (!(projected > 0)) continue;
    (Number(player.position) === 1 ? back : front).push({ player, projected });
  }
  front.sort((a, b) => b.projected - a.projected);
  back.sort((a, b) => b.projected - a.projected);
  return { front, back };
}

function bestFormation(front, back, maxFront, maxBack) {
  const plans = [[3, 2], [2, 3]].map(([frontSlots, backSlots]) => {
    const f = Math.min(frontSlots, maxFront, front.length);
    const b = Math.min(backSlots, maxBack, back.length);
    let points = 0;
    for (let i = 0; i < f; i++) points += front[i].projected;
    for (let i = 0; i < b; i++) points += back[i].projected;
    return { frontCount: f, backCount: b, count: f + b, points };
  });
  return plans.sort((a, b) => b.count - a.count || b.points - a.points)[0];
}

function selectDailyLineup(roster, event, rules) {
  const { front, back } = activeBuckets(roster, event);
  const best = bestFormation(front, back, number(rules.maxPlay?.[2], 3), number(rules.maxPlay?.[1], 3));
  const players = [
    ...front.slice(0, best.frontCount).map(item => ({ ...item.player, projected: item.projected })),
    ...back.slice(0, best.backCount).map(item => ({ ...item.player, projected: item.projected })),
  ];
  return {
    players, points: best.points,
    missing: 5 - players.length,
    full: players.length === 5,
    availableFront: front.length, availableBack: back.length,
  };
}

function lineupSummary(roster, event, rules) {
  const { front, back } = activeBuckets(roster, event);
  const best = bestFormation(front, back, number(rules.maxPlay?.[2], 3), number(rules.maxPlay?.[1], 3));
  return { points: best.points, count: best.count, full: best.count === 5 };
}

function evaluate(roster, events, rules, totalBudget = 1000) {
  const daily = events.map(event => ({ event, ...selectDailyLineup(roster, event, rules) }));
  const fullSlots = daily.reduce((sum, day) => sum + day.players.length, 0);
  const fullDays = daily.filter(day => day.full).length;
  const points = daily.reduce((sum, day) => sum + day.points, 0);
  const cost = roster.reduce((sum, player) => sum + number(player.cost), 0);
  const bankReserve = Math.max(0, Math.min(45, totalBudget - cost));
  return {
    daily, fullSlots, appearances: fullSlots, fullDays, points, netPoints: points,
    cost, value: points / Math.max(1, cost), budget: -cost,
    budgetUtility: points + bankReserve * 0.45,
  };
}

function compare(a, b, mode) {
  for (const key of MODE_ORDER[mode] ?? MODE_ORDER.score) {
    const left = number(a[key]), right = number(b[key]);
    if (Math.abs(left - right) > 1e-7) return right - left;
  }
  return 0;
}

function candidatePool(players, locks, events) {
  const ids = new Set(locks.map(player => String(player.id)));
  const scored = [];
  for (const player of players) {
    if (ids.has(String(player.id)) || !isAvailable(player)) continue;
    const windowPoints = events.reduce((sum, ev) => {
      const opp = eventOpponents(ev);
      return opp.has(String(player.team)) ? sum + playerProjectionForEvent(player, ev) : sum;
    }, 0);
    const healthy = playerHealthyProjection(player);
    if (!(windowPoints > 0 || healthy > 0)) continue;
    const scheduleGames = events.reduce((n, ev) => n + (eventOpponents(ev).has(String(player.team)) ? 1 : 0), 0);
    scored.push({
      player,
      projected: healthy,
      scheduleGames,
      value: windowPoints,
      pointsPerCost: windowPoints / Math.max(1, number(player.cost, 1)),
    });
  }
  const retained = new Set();
  const perGroup = new Map();
  for (const item of [...scored].sort((a, b) => b.value - a.value)) {
    const key = `${item.player.team}:${item.player.position}`;
    const count = perGroup.get(key) ?? 0;
    if (count < 4) { retained.add(String(item.player.id)); perGroup.set(key, count + 1); }
  }
  const cheapGroup = new Map();
  for (const item of [...scored].sort((a, b) => number(a.player.cost) - number(b.player.cost))) {
    const key = `${item.player.team}:${item.player.position}`;
    const count = cheapGroup.get(key) ?? 0;
    if (count < 2) { retained.add(String(item.player.id)); cheapGroup.set(key, count + 1); }
  }
  for (const item of [...scored].sort((a, b) => b.pointsPerCost - a.pointsPerCost).slice(0, 110)) retained.add(String(item.player.id));
  for (const item of [...scored].sort((a, b) => b.projected - a.projected).slice(0, 60)) retained.add(String(item.player.id));
  return scored.filter(item => retained.has(String(item.player.id))).map(item => item.player);
}

function sumTop(sortedDesc, k, extra) {
  if (k <= 0) return 0;
  if (extra == null) {
    let sum = 0;
    for (let index = 0; index < k && index < sortedDesc.length; index++) sum += sortedDesc[index];
    return sum;
  }
  let sum = 0, cursor = 0, placed = false;
  for (let taken = 0; taken < k; taken++) {
    const hasArray = cursor < sortedDesc.length;
    if (!placed && (!hasArray || extra >= sortedDesc[cursor])) { sum += extra; placed = true; }
    else if (hasArray) sum += sortedDesc[cursor++];
    else break;
  }
  return sum;
}

function createEvaluator(events, rules) {
  const maxFront = number(rules.maxPlay?.[2], 3);
  const maxBack = number(rules.maxPlay?.[1], 3);
  const teamSets = events.map(event => {
    const set = new Set();
    for (const game of event.games ?? []) { set.add(String(game.home)); set.add(String(game.away)); }
    return set;
  });

  function formationOf(front, back, frontExtra, backExtra) {
    const frontLen = front.length + (frontExtra == null ? 0 : 1);
    const backLen = back.length + (backExtra == null ? 0 : 1);
    const aFront = Math.min(3, maxFront, frontLen), aBack = Math.min(2, maxBack, backLen);
    const bFront = Math.min(2, maxFront, frontLen), bBack = Math.min(3, maxBack, backLen);
    const pointsA = sumTop(front, aFront, frontExtra) + sumTop(back, aBack, backExtra);
    const pointsB = sumTop(front, bFront, frontExtra) + sumTop(back, bBack, backExtra);
    const countA = aFront + aBack, countB = bFront + bBack;
    return countA > countB || (countA === countB && pointsA >= pointsB) ? { count: countA, points: pointsA } : { count: countB, points: pointsB };
  }

  function prepare(roster) {
    return events.map((event, index) => {
      const set = teamSets[index];
      const front = [], back = [];
      for (const player of roster) {
        if (!set.has(String(player.team)) || !isAvailable(player)) continue;
        const projected = playerProjectionForEvent(player, event);
        if (!(projected > 0)) continue;
        (Number(player.position) === 1 ? back : front).push(projected);
      }
      front.sort((a, b) => b - a);
      back.sort((a, b) => b - a);
      return { front, back, base: formationOf(front, back, null, null) };
    });
  }

  function aggregate(days, extra) {
    const extraTeam = extra ? String(extra.team) : null;
    const extraAvailable = extra ? isAvailable(extra) : false;
    const extraPosition = extra ? Number(extra.position) : 0;
    let points = 0, count = 0, fullDays = 0;
    for (let index = 0; index < days.length; index++) {
      const day = days[index];
      let frontExtra = null, backExtra = null;
      if (extraTeam && extraAvailable && teamSets[index].has(extraTeam)) {
        const projected = playerProjectionForEvent(extra, events[index]);
        if (projected > 0) { if (extraPosition === 1) backExtra = projected; else frontExtra = projected; }
      }
      const result = frontExtra == null && backExtra == null ? day.base : formationOf(day.front, day.back, frontExtra, backExtra);
      points += result.points;
      count += result.count;
      if (result.count === 5) fullDays++;
    }
    return { points, count, fullDays };
  }

  return { prepare, aggregate };
}

function optimize(players, lockedIds, events, options, mode, lockedCosts = null) {
  const squadSize = number(options.squadSize, 10);
  const budget = number(options.budget, 1000);
  const teamLimit = number(options.teamLimit, 2);
  const locks = lockedIds.map(id => {
    const player = players.find(item => String(item.id) === String(id));
    if (!player) return null;
    const override = lockedCosts?.get(String(id));
    return override == null ? player : { ...player, cost: override };
  }).filter(Boolean);
  if (locks.length !== new Set(lockedIds.map(String)).size) throw new Error('锁定列表中有球员不在当前球员库中，请刷新数据后重新选择。');
  if (locks.length > squadSize) throw new Error(`锁定了 ${locks.length} 人，超过 ${squadSize} 人的球队名额。`);
  if (locks.reduce((sum, player) => sum + number(player.cost), 0) > budget) throw new Error('锁定球员的身价已超过预算，请调高预算或取消部分锁定。');
  const lockTeamCounts = new Map();
  const lockPositionCounts = new Map();
  for (const player of locks) lockTeamCounts.set(String(player.team), (lockTeamCounts.get(String(player.team)) ?? 0) + 1);
  for (const player of locks) lockPositionCounts.set(String(player.position), (lockPositionCounts.get(String(player.position)) ?? 0) + 1);
  if ([...lockTeamCounts.values()].some(count => count > teamLimit)) throw new Error(`锁定球员违反了每队最多 ${teamLimit} 人的规则。`);
  if (Object.entries(options.squadByPosition ?? {}).some(([position, limit]) => (lockPositionCounts.get(position) ?? 0) > number(limit, 5))) throw new Error('锁定球员的前后场比例超过游戏阵容限制。');

  const evaluator = createEvaluator(events, options);
  const seed = locks.map(player => ({ ...player, ppg: playerProjection(player) }));
  const pool = candidatePool(players, locks, events);
  const beamWidth = 20;
  const cheapest = pool.reduce((min, player) => Math.min(min, number(player.cost)), Infinity);

  const metricsOf = (roster, days, extra) => {
    const aggregate = evaluator.aggregate(days, extra);
    const cost = roster.reduce((sum, player) => sum + number(player.cost), 0) + (extra ? number(extra.cost) : 0);
    const bankReserve = Math.max(0, Math.min(45, budget - cost));
    return {
      points: aggregate.points, netPoints: aggregate.points,
      fullSlots: aggregate.count, appearances: aggregate.count, fullDays: aggregate.fullDays,
      cost, budget: -cost, value: aggregate.points / Math.max(1, cost),
      budgetUtility: aggregate.points + bankReserve * 0.45,
    };
  };

  let beam = [{ roster: seed, days: evaluator.prepare(seed) }];
  for (let size = seed.length; size < squadSize; size++) {
    const next = new Map();
    for (const node of beam) {
      const roster = node.roster;
      const rosterIds = new Set(roster.map(player => String(player.id)));
      const teamCounts = new Map();
      const positions = new Map();
      let spent = 0;
      for (const player of roster) {
        teamCounts.set(String(player.team), (teamCounts.get(String(player.team)) ?? 0) + 1);
        positions.set(String(player.position), (positions.get(String(player.position)) ?? 0) + 1);
        spent += number(player.cost);
      }
      for (const player of pool) {
        const id = String(player.id), team = String(player.team), position = String(player.position);
        if (rosterIds.has(id) || spent + number(player.cost) + cheapest * (squadSize - size - 1) > budget) continue;
        if ((teamCounts.get(team) ?? 0) >= teamLimit || (positions.get(position) ?? 0) >= number(options.squadByPosition?.[position], 5)) continue;
        const combined = [...roster, player];
        const key = combined.map(item => String(item.id)).sort().join(',');
        if (next.has(key)) continue;
        next.set(key, { roster: combined, metrics: metricsOf(node.roster, node.days, player) });
      }
    }
    if (!next.size) throw new Error(`当前锁定球员和预算下无法补齐完整阵容（已选 ${size} 人），请增加预算或减少锁定球员。`);
    const ranked = [...next.values()].sort((a, b) => compare(a.metrics, b.metrics, mode));
    const buckets = new Map();
    for (const item of ranked) {
      const positions = new Map();
      for (const player of item.roster) positions.set(String(player.position), (positions.get(player.position) ?? 0) + 1);
      const signature = `${[...positions].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([key, count]) => `${key}:${count}`).join(',')}|${Math.floor(item.metrics.cost / 100)}`;
      const bucket = buckets.get(signature) ?? [];
      if (bucket.length < 5) bucket.push(item);
      buckets.set(signature, bucket);
    }
    const selected = [];
    const groups = [...buckets.values()];
    for (let rank = 0; selected.length < beamWidth; rank++) {
      let added = false;
      for (const group of groups) {
        if (group[rank]) { selected.push(group[rank]); added = true; }
        if (selected.length >= beamWidth) break;
      }
      if (!added) break;
    }
    beam = selected.map(item => ({ roster: item.roster, days: evaluator.prepare(item.roster) }));
  }
  return beam.map(node => ({ roster: node.roster, metrics: evaluate(node.roster, events, options, budget) }))
    .sort((a, b) => compare(a.metrics, b.metrics, mode));
}

function fantasyWeekKey(event) { return String(event.gameweek ?? event.name?.match(/Gameweek\s+(\d+)/i)?.[1] ?? event.id); }

function summarizeTeams(data, roster, events) {
  const counts = new Map();
  for (const player of roster) counts.set(String(player.team), (counts.get(String(player.team)) ?? 0) + 1);
  const weeks = new Map();
  for (const event of events) {
    const key = fantasyWeekKey(event);
    const week = weeks.get(key) ?? { key, name: `第 ${key} 周`, events: [], teamGames: new Map() };
    week.events.push(event);
    for (const game of event.games ?? []) for (const id of [game.home, game.away]) week.teamGames.set(String(id), (week.teamGames.get(String(id)) ?? 0) + 1);
    weeks.set(key, week);
  }
  return [...weeks.values()].map(week => {
    const targets = [...week.teamGames.entries()].map(([id, games]) => ({ team: data.teams.find(item => String(item.id) === id), id, games, held: counts.get(id) ?? 0 }))
      .filter(item => item.team).sort((a, b) => b.games - a.games || b.held - a.held).slice(0, 6);
    const allTeamGames = Object.fromEntries([...week.teamGames.entries()]);
    return { key: week.key, name: week.name, events: week.events, targets, allTeamGames };
  });
}

function lineupForDay(roster, event, rules) {
  const prepared = roster.map(player => ({ ...player, risk: playerProjection(player), projected: playerProjectionForEvent(player, event) }));
  const lineup = selectDailyLineup(prepared, event, rules);
  const starterIds = new Set(lineup.players.map(p => String(p.id)));
  const opponents = eventOpponents(event);
  const bench = prepared
    .filter(p => !starterIds.has(String(p.id)))
    .map(player => ({
      id: player.id,
      name: player.fullName || player.web_name || player.name,
      team: player.team,
      cost: player.cost,
      position: player.position,
      photoUrl: player.photoUrl ?? null,
      hasGame: opponents.has(String(player.team)),
      projection: opponents.has(String(player.team)) ? Number(player.projected.toFixed(1)) : 0,
      status: player.status ?? 'a',
      news: player.news ?? '',
    }));
  return {
    event, games: event.games ?? [],
    starters: lineup.players.map(player => ({
      id: player.id, name: player.fullName || player.web_name || player.name, team: player.team, cost: player.cost,
      position: player.position, photoUrl: player.photoUrl ?? null,
      projection: Number(player.projected.toFixed(1)), locked: player.locked === true,
    })),
    bench,
    availableFront: lineup.availableFront, availableBack: lineup.availableBack,
    missing: lineup.missing, full: lineup.full, points: Number(lineup.points.toFixed(1)),
  };
}

/**
 * 真正分化 4 套模式的内部搜索评分（含银行结余偏好与锁价增值损耗惩罚）：
 * - score: 净得分绝对优先，轻微惜售锁价核心
 * - steady: 排满天数绝对优先
 * - games: 总首发人次优先
 * - budget: 净得分 + 保留 $3.0~$4.5 机动余钱 + 强力保护已涨价球员
 */
function coverageScore(coverage, penalty, mode, moneyBank = 0, lockedValueLoss = 0) {
  const net = coverage.points - penalty;
  if (mode === 'steady') return coverage.fullDays * 10_000 + net * 100 + coverage.slots * 20 - lockedValueLoss * 40;
  if (mode === 'games') return coverage.slots * 3_500 + coverage.fullDays * 800 + net * 100 - lockedValueLoss * 40;
  if (mode === 'budget') {
    const reserveBonus = Math.min(45, Math.max(0, moneyBank)) * 220;
    return net * 1_000 + reserveBonus - lockedValueLoss * 450 + coverage.fullDays * 20 + coverage.slots;
  }
  return net * 1_000 + coverage.fullDays * 12 + coverage.slots - lockedValueLoss * 90;
}

function weekCoverage(roster, events, rules, penalty = 0, mode = 'score', moneyBank = 0, lockedValueLoss = 0) {
  const days = events.map(event => lineupSummary(roster, event, rules));
  const fullDays = days.filter(day => day.full).length;
  const slots = days.reduce((sum, day) => sum + day.count, 0);
  const points = days.reduce((sum, day) => sum + day.points, 0);
  return {
    days, fullDays, slots, points,
    netPoints: points - penalty, penalty,
    score: coverageScore({ fullDays, slots, points }, penalty, mode, moneyBank, lockedValueLoss),
  };
}

function futureStarts(roster, events, rules, playerId) {
  const id = String(playerId);
  let count = 0;
  for (const event of events) {
    if (selectDailyLineup(roster, event, rules).players.some(player => String(player.id) === id)) count++;
  }
  return count;
}

function trimWildcard(info) {
  const brief = player => ({
    id: player.id, name: player.fullName || player.name, team: player.team,
    cost: Number(player.cost), position: player.position, photoUrl: player.photoUrl ?? null,
  });
  return {
    eventId: info.event?.id ?? null, eventLabel: info.eventLabel, deadline: info.event?.deadline ?? null,
    dayIndex: info.dayIndex, wallet: info.wallet, spend: info.spend, bank: info.bank,
    forced: info.forced === true,
    keep: info.keep.map(brief), sold: info.sold.map(brief), bought: info.bought.map(brief),
    afterRoster: info.afterRoster.map(brief),
  };
}

const allStarCache = new Map();

function rentalSquad(data, event, rules, wallet) {
  const key = `${event?.id}:${Math.round(number(wallet))}`;
  if (allStarCache.has(key)) return allStarCache.get(key);
  let result = null;
  try {
    const rebuilt = optimize(data.players, [], [event], { ...rules, budget: number(wallet) }, 'score');
    const rental = rebuilt[0]?.roster ?? [];
    const spend = rental.reduce((sum, player) => sum + number(player.cost), 0);
    if (rental.length === number(rules.squadSize, 10) && spend <= number(wallet)) {
      result = { roster: rental.map(player => ({ ...player, sellingPrice: number(player.cost) })), spend };
    }
  } catch { result = null; }
  allStarCache.set(key, result);
  return result;
}

function evaluateAllStar(data, roster, event, rules, wallet, starterSlots) {
  const before = lineupSummary(roster, event, rules);
  if (before.count >= starterSlots) return null;
  const rental = rentalSquad(data, event, rules, wallet);
  if (!rental) return null;
  const after = selectDailyLineup(rental.roster, event, rules);
  if (after.players.length <= before.count) return null;
  return { before, after, rental };
}

/**
 * 同日 2-for-2 打包换人搜索（专门解决单步贪心搜不到「一降一升凑超巨」组合拳的盲区）。
 * 仅在本周手握 2 个免费 FT 且未处于强制清算指定球员时触发，候选池做精简剪枝保证 < 15ms 完成。
 */
function findBestTwoForTwoPackage({
  roster, candidates, remainingEvents, rules, moneyBank, penalty, mode,
  locked, acquiredThisWeek, teamsPlayingToday, before, cumulativeValueLoss,
}) {
  const sellable = roster.filter(p =>
    !locked.has(String(p.id))
    && !acquiredThisWeek.has(String(p.id))
    && !teamsPlayingToday.has(String(p.team)),
  );
  if (sellable.length < 2) return null;

  // 为每个位置挑选「前 5 高产出核心（升级目标）+ 前 4 低价高性价比底座（降级腾钱）」
  const remainingGames = new Map();
  for (const ev of remainingEvents) {
    for (const g of ev.games ?? []) {
      remainingGames.set(String(g.home), (remainingGames.get(String(g.home)) ?? 0) + 1);
      remainingGames.set(String(g.away), (remainingGames.get(String(g.away)) ?? 0) + 1);
    }
  }
  const rosterIds = new Set(roster.map(p => String(p.id)));
  const byPosPool = new Map();
  for (const pos of ['1', '2']) {
    const group = candidates
      .filter(p => String(p.position) === pos && !rosterIds.has(String(p.id)) && remainingGames.has(String(p.team)))
      .map(p => {
        const gCount = remainingGames.get(String(p.team)) ?? 1;
        const val = playerHealthyProjection(p) * gCount;
        return { p, val, cost: number(p.cost, 50), eff: val / Math.max(35, number(p.cost, 50)) };
      });
    const stars = [...group].sort((a, b) => b.val - a.val).slice(0, 4).map(x => x.p);
    const enablers = [...group].filter(x => x.cost <= 85).sort((a, b) => b.eff - a.eff).slice(0, 3).map(x => x.p);
    const merged = [];
    const seen = new Set();
    for (const item of [...stars, ...enablers]) {
      if (!seen.has(String(item.id))) { seen.add(String(item.id)); merged.push(item); }
    }
    byPosPool.set(pos, merged);
  }

  const ceilingOf = p => playerHealthyProjection(p) * (remainingGames.get(String(p.team)) ?? 0);
  const baseTeamCounts = new Map();
  for (const p of roster) baseTeamCounts.set(String(p.team), (baseTeamCounts.get(String(p.team)) ?? 0) + 1);
  const teamLimit = number(rules.teamLimit, 2);
  const minBankTarget = mode === 'budget' ? Math.min(25, Math.max(moneyBank, 25)) : 0;

  let bestPkg = null;
  for (let i = 0; i < sellable.length; i++) {
    const outA = sellable[i];
    const saleA = number(outA.sellingPrice, number(outA.cost));
    const lossA = Math.max(0, number(outA.cost) - saleA);
    if (mode === 'budget' && lossA >= 5) continue;
    const outCeilA = ceilingOf(outA);
    const poolA = byPosPool.get(String(outA.position)) ?? [];

    for (let j = i + 1; j < sellable.length; j++) {
      const outB = sellable[j];
      const saleB = number(outB.sellingPrice, number(outB.cost));
      const lossB = Math.max(0, number(outB.cost) - saleB);
      if (mode === 'budget' && lossB >= 5) continue;
      const outCeilSum = outCeilA + ceilingOf(outB);
      const poolB = byPosPool.get(String(outB.position)) ?? [];
      const samePos = String(outA.position) === String(outB.position);

      for (let aIdx = 0; aIdx < poolA.length; aIdx++) {
        const inA = poolA[aIdx];
        const inCeilA = ceilingOf(inA);
        const bStart = samePos ? aIdx + 1 : 0;
        for (let bIdx = bStart; bIdx < poolB.length; bIdx++) {
          const inB = poolB[bIdx];
          if (String(inA.id) === String(inB.id)) continue;
          const nextBank = moneyBank + saleA + saleB - number(inA.cost) - number(inB.cost);
          if (nextBank < 0) continue;
          if (mode === 'budget' && nextBank < Math.min(moneyBank, 25) && nextBank < minBankTarget) continue;
          // 理论上界剪枝：若两名新援剩余全部场次健康总分上界都不如卖出的两人（且无赛程补位需求），直接跳过重评估
          if (mode === 'score' && inCeilA + ceilingOf(inB) < outCeilSum - 8) continue;

          // 校验每队人数上限
          const tA = String(inA.team), tB = String(inB.team);
          const decA = (String(outA.team) === tA ? 1 : 0) + (String(outB.team) === tA ? 1 : 0);
          const decB = (String(outA.team) === tB ? 1 : 0) + (String(outB.team) === tB ? 1 : 0);
          if (tA === tB) {
            if ((baseTeamCounts.get(tA) ?? 0) - decA + 2 > teamLimit) continue;
          } else {
            if ((baseTeamCounts.get(tA) ?? 0) - decA + 1 > teamLimit) continue;
            if ((baseTeamCounts.get(tB) ?? 0) - decB + 1 > teamLimit) continue;
          }

          const repA = { ...inA, sellingPrice: number(inA.cost), locked: false };
          const repB = { ...inB, sellingPrice: number(inB.cost), locked: false };
          const nextRoster = roster.map(p =>
            String(p.id) === String(outA.id) ? repA : String(p.id) === String(outB.id) ? repB : p,
          );
          const totalValueLoss = cumulativeValueLoss + lossA + lossB;
          const after = weekCoverage(nextRoster, remainingEvents, rules, penalty, mode, nextBank, totalValueLoss);
          const regressed = after.days.some((day, idx) => day.count < Math.min(MIN_STARTERS_SAFE_LINE, before.days[idx].count));
          if (regressed) continue;

          const pointsGain = after.points - before.points;
          const coverageGain = after.fullDays - before.fullDays;
          const slotsGain = after.slots - before.slots;
          if (mode === 'steady' && coverageGain < 0) continue;
          if (mode === 'games' && slotsGain < 0) continue;
          if (pointsGain < DEFAULT_FT_THRESHOLD * 2 && coverageGain <= 0) continue;

          const scoreGain = after.score - before.score;
          if (!bestPkg || scoreGain > bestPkg.scoreGain) {
            bestPkg = {
              outA, outB, inA, inB,
              nextRoster, nextBank, after,
              pointsGain, coverageGain, slotsGain, scoreGain,
              addedLoss: lossA + lossB,
            };
          }
        }
      }
    }
  }
  return bestPkg;
}

function planDailyTransfers(data, startingRoster, events, rules, lockedIds, {
  initialMoneyBank, mode = 'score', ftThreshold = DEFAULT_FT_THRESHOLD, paidThreshold = DEFAULT_PAID_THRESHOLD,
  firstWeekFreeTransfers = null, paidLimit = DEFAULT_PAID_LIMIT, buildDayFree = true,
  wildcardDay = -1, wildcardForce = false, useAllStar = true, mustIds = [], avoidIds = [],
} = {}) {
  const locked = new Set(lockedIds.map(String));
  const must = new Set(mustIds.map(String));
  const avoid = new Set(avoidIds.map(String));
  const paidCost = number(rules.paidTransferCost, 100);
  // steady 与 budget 模式默认克制不扣分换人；score 与 games 允许在净赚显著时扣分换人
  const allowPaid = mode === 'score' || mode === 'games';
  const perWeekQuota = Math.max(0, Math.min(FREE_TRANSFERS_PER_WEEK, number(rules.freeTransfersPerWeek, FREE_TRANSFERS_PER_WEEK)));
  const firstWeekQuota = firstWeekFreeTransfers == null ? perWeekQuota : Math.max(0, Math.min(FREE_TRANSFERS_PER_WEEK, number(firstWeekFreeTransfers, perWeekQuota)));
  const paidCap = Math.max(0, Math.min(MAX_PAID_TRANSFERS_PER_WEEK, number(paidLimit, DEFAULT_PAID_LIMIT)));
  const byWeek = new Map();
  for (const event of events) {
    const key = fantasyWeekKey(event);
    if (!byWeek.has(key)) byWeek.set(key, { key, name: `第 ${key} 周`, events: [] });
    byWeek.get(key).events.push(event);
  }
  const candidatesByTeamPosition = new Map();
  const weekTeamGames = new Map();
  for (const event of events) for (const game of event.games ?? []) for (const id of [game.home, game.away]) weekTeamGames.set(String(id), (weekTeamGames.get(String(id)) ?? 0) + 1);
  for (const player of data.players.filter(isAvailable)) {
    const team = String(player.team);
    if (!weekTeamGames.has(team)) continue;
    const key = `${team}:${player.position}`;
    const bucket = candidatesByTeamPosition.get(key) ?? [];
    bucket.push(player);
    candidatesByTeamPosition.set(key, bucket);
  }
  const candidates = [...candidatesByTeamPosition.values()].flatMap(bucket => bucket
    .sort((a, b) => playerHealthyProjection(b) - playerHealthyProjection(a) || number(a.cost) - number(b.cost)).slice(0, 4));
  let roster = startingRoster.map(player => ({ ...player, locked: locked.has(String(player.id)) }));
  let moneyBank = initialMoneyBank == null ? Math.max(0, number(rules.budget, 1000) - roster.reduce((sum, player) => sum + number(player.cost), 0)) : number(initialMoneyBank);
  let penalty = 0;
  let paidUsed = 0;
  let cumulativeValueLoss = 0;
  let wildcardInfo = null;
  const daily = [];
  const weekly = [];
  let horizonIndex = 0;

  const weekList = [...byWeek.values()];
  for (let weekIndex = 0; weekIndex < weekList.length; weekIndex++) {
    const week = weekList[weekIndex];
    const availableAtStart = weekIndex === 0 ? firstWeekQuota : perWeekQuota;
    let available = availableAtStart;
    let paidThisWeek = 0;
    const transfers = [];
    const acquiredThisWeek = new Set();
    for (let dayIndex = 0; dayIndex < week.events.length; dayIndex++) {
      const remainingEvents = events.slice(horizonIndex);
      horizonIndex++;
      const dayTransfers = [];
      if (daily.length === 0 && dayIndex === 0 && buildDayFree) {
        daily.push({ ...lineupForDay(roster, week.events[dayIndex], rules), transfers: dayTransfers, roster: roster.map(player => ({ ...player })), penaltySoFar: penalty, moneyBankAfter: moneyBank, wildcard: null });
        continue;
      }
      if (wildcardDay === horizonIndex - 1 && !wildcardInfo) {
        const remaining = events.slice(horizonIndex - 1);
        const wallet = roster.reduce((sum, player) => sum + number(player.sellingPrice, number(player.cost)), 0) + moneyBank;
        const lockedCosts = new Map();
        for (const id of locked) {
          const player = roster.find(item => String(item.id) === String(id)) ?? data.players.find(item => String(item.id) === String(id));
          if (player) lockedCosts.set(String(id), number(player.sellingPrice, number(player.cost)));
        }
        try {
          const rebuilt = optimize(data.players, [...locked], remaining, { ...rules, budget: wallet }, mode, lockedCosts);
          const rebuiltRoster = rebuilt[0]?.roster ?? [];
          const spend = rebuiltRoster.reduce((sum, player) => sum + number(player.cost), 0);
          const keepPoints = evaluate(roster, remaining, rules, wallet).points;
          const rebuildPoints = rebuiltRoster.length ? evaluate(rebuiltRoster, remaining, rules, wallet).points : 0;
          const feasible = rebuiltRoster.length === number(rules.squadSize, 10) && wallet - spend >= 0;
          const better = feasible && rebuildPoints > keepPoints + 1e-6;
          if (better || (wildcardForce && feasible)) {
            const before = roster.map(player => ({ ...player }));
            const beforeIds = new Set(before.map(player => String(player.id)));
            const nextRoster = better
              ? rebuiltRoster.map(player => ({ ...player, sellingPrice: number(player.cost), locked: locked.has(String(player.id)) }))
              : roster.map(player => ({ ...player }));
            const afterIds = new Set(nextRoster.map(player => String(player.id)));
            const event = week.events[dayIndex];
            const spent = nextRoster.reduce((sum, player) => sum + number(player.cost), 0);
            wildcardInfo = {
              event, dayIndex: horizonIndex - 1, eventLabel: eventLabel(event),
              wallet, spend: better ? spend : spent, bank: wallet - (better ? spend : spent),
              forced: !better,
              keep: nextRoster.filter(player => beforeIds.has(String(player.id))),
              sold: before.filter(player => !afterIds.has(String(player.id))),
              bought: nextRoster.filter(player => !beforeIds.has(String(player.id))),
              afterRoster: nextRoster.map(player => ({ ...player })),
            };
            roster = nextRoster;
            if (better) moneyBank = wallet - spend;
          }
        } catch { /* fallback */ }
      }

      const daysLeftInWeek = week.events.length - dayIndex;
      while (true) {
        const isPaid = available <= 0;
        if (isPaid && (!allowPaid || paidThisWeek >= paidCap)) break;
        const catchingUp = !isPaid && available >= daysLeftInWeek;
        const transferCost = isPaid ? paidCost : 0;
        const threshold = isPaid ? paidThreshold : (catchingUp ? PAVING_MIN_GAIN : ftThreshold);
        const before = weekCoverage(roster, remainingEvents, rules, penalty, mode, moneyBank, cumulativeValueLoss);
        const teamsPlayingToday = new Set((week.events[dayIndex].games ?? []).flatMap(game => [String(game.home), String(game.away)]));

        const remainingGames = new Map();
        for (const upcoming of remainingEvents) for (const game of upcoming.games ?? []) for (const id of [game.home, game.away]) remainingGames.set(String(id), (remainingGames.get(String(id)) ?? 0) + 1);
        const incomingByPosition = new Map();
        const starterSlots = number(rules.squadPlay, 5);
        const gapTeams = new Set();
        for (const [index, day] of before.days.entries()) {
          if (day.count >= starterSlots) continue;
          for (const game of remainingEvents[index]?.games ?? []) { gapTeams.add(String(game.home)); gapTeams.add(String(game.away)); }
        }
        for (const player of candidates) {
          if (!remainingGames.has(String(player.team))) continue;
          const position = String(player.position);
          const bucket = incomingByPosition.get(position) ?? [];
          bucket.push({ player, value: playerHealthyProjection(player) * (remainingGames.get(String(player.team)) ?? 1), gap: gapTeams.has(String(player.team)) });
          incomingByPosition.set(position, bucket);
        }
        const incomingToday = [...incomingByPosition.values()].flatMap(bucket => {
          const ranked = [...bucket].sort((a, b) => b.value - a.value);
          const picked = ranked.slice(0, 10);
          const extra = ranked.filter(item => item.gap && !picked.includes(item)).slice(0, 4);
          return [...picked, ...extra].map(item => item.player);
        });

        const mustMissing = [...must].filter(id => !roster.some(player => String(player.id) === id));
        const forcedIncoming = mustMissing
          .map(id => data.players.find(player => String(player.id) === id))
          .filter(player => player && isAvailable(player) && !roster.some(item => String(item.id) === String(player.id)));
        const settling = forcedIncoming.length > 0 || roster.some(player => avoid.has(String(player.id)));
        const incomingPool = [...incomingToday, ...forcedIncoming.filter(player => !incomingToday.some(item => String(item.id) === String(player.id)))];
        const outgoingPool = settling
          ? roster.filter(player => !locked.has(String(player.id)) && !acquiredThisWeek.has(String(player.id)))
          : roster.filter(player => !locked.has(String(player.id)) && !acquiredThisWeek.has(String(player.id)) && !teamsPlayingToday.has(String(player.team)));
        if (!incomingPool.length || !outgoingPool.length) break;

        let best = null;
        const teamCounts = new Map();
        for (const player of roster) teamCounts.set(String(player.team), (teamCounts.get(String(player.team)) ?? 0) + 1);
        for (const outgoing of outgoingPool) {
          const forcedOut = avoid.has(String(outgoing.id));
          if (!forcedOut && teamsPlayingToday.has(String(outgoing.team))) continue;
          const saleValue = number(outgoing.sellingPrice, number(outgoing.cost));
          const valueLoss = Math.max(0, number(outgoing.cost) - saleValue);
          for (const incoming of incomingPool) {
            const forcedIn = must.has(String(incoming.id)) && !roster.some(player => String(player.id) === String(incoming.id));
            if (Number(incoming.position) !== Number(outgoing.position) || roster.some(player => String(player.id) === String(incoming.id))) continue;
            const sameTeamSwap = String(incoming.team) === String(outgoing.team);
            if (!sameTeamSwap && (teamCounts.get(String(incoming.team)) ?? 0) >= number(rules.teamLimit, 2)) continue;
            const purchaseValue = number(incoming.cost);
            const nextMoneyBank = moneyBank + saleValue - purchaseValue;
            if (nextMoneyBank < 0) continue;
            const replacement = { ...incoming, sellingPrice: purchaseValue, locked: locked.has(String(incoming.id)) };
            const nextRoster = roster.map(player => String(player.id) === String(outgoing.id) ? replacement : player);
            const nextValueLoss = cumulativeValueLoss + valueLoss;
            const after = weekCoverage(nextRoster, remainingEvents, rules, penalty + transferCost, mode, nextMoneyBank, nextValueLoss);
            const regressed = after.days.some((day, index) => day.count < Math.min(MIN_STARTERS_SAFE_LINE, before.days[index].count));
            if (regressed) continue;
            const pointsGain = after.points - before.points;
            const coverageGain = after.fullDays - before.fullDays;
            const slotsGain = after.slots - before.slots;
            const forced = forcedOut || forcedIn;
            const covers = !isPaid && (coverageGain > 0 || slotsGain > 0);
            if (!forced) {
              if (mode === 'steady' && coverageGain < 0) continue;
              if (mode === 'games' && slotsGain < 0) continue;
              // budget 模式护栏：保护已涨价 >= $0.5 的核心不贱卖，且优先维持/积累 >= $2.5 机动余钱
              if (mode === 'budget') {
                if (valueLoss >= 5) continue;
                if (moneyBank >= 25 && nextMoneyBank < 25) continue;
                if (moneyBank < 25 && nextMoneyBank < moneyBank && pointsGain < 18) continue;
              }
              const accepted = mode === 'steady'
                ? coverageGain > 0 || pointsGain - transferCost >= threshold
                : mode === 'games'
                  ? slotsGain > 0 || pointsGain - transferCost >= threshold
                  : pointsGain - transferCost >= threshold || (covers && pointsGain - transferCost >= -COVER_LOSS_LIMIT);
              if (!accepted) continue;
            }
            const gain = after.score - before.score;
            const priority = (forcedOut ? 2 : 0) + (forcedIn ? 1 : 0);
            const coverRank = !isPaid && coverageGain > 0 ? 1 : 0;
            if (!best || priority > best.priority
              || (priority === best.priority && coverRank > best.coverRank)
              || (priority === best.priority && coverRank === best.coverRank && gain > best.gain)) {
              best = { outgoing, incoming, nextRoster, nextMoneyBank, gain, before, after, pointsGain, transferCost, priority, coverRank, valueLoss };
            }
          }
        }

        // 当本周手握 2 个免费 FT 且非强制指定清算时，同步搜索「2-for-2 一降一升打包换人」！
        if (!settling && !isPaid && available >= 2) {
          const pkg = findBestTwoForTwoPackage({
            roster, candidates, remainingEvents, rules, moneyBank, penalty, mode,
            locked, acquiredThisWeek, teamsPlayingToday, before, cumulativeValueLoss,
          });
          // 若打包换人比单笔贪心高出显著优势（或单笔无解而打包有正收益）则采纳双笔联动！
          const singleDoubleBound = best ? best.pointsGain * 1.85 + PACKAGE_EXTRA_EDGE : DEFAULT_FT_THRESHOLD * 2;
          if (pkg && (!best || pkg.pointsGain > singleDoubleBound)) {
            const event = week.events[dayIndex];
            const completedDays = dayIndex ? daily.slice(-dayIndex) : [];
            const priorSlots = completedDays.reduce((sum, day) => sum + day.starters.length, 0);
            const previousFullDays = completedDays.filter(day => day.full).length;

            // 执行联动第 1 笔与第 2 笔
            const pairs = [[pkg.outA, pkg.inA], [pkg.outB, pkg.inB]];
            for (let pIdx = 0; pIdx < 2; pIdx++) {
              const [outP, inP] = pairs[pIdx];
              const previouslyEarnedStarts = completedDays.filter(day => day.starters.some(pl => String(pl.id) === String(outP.id))).length;
              const incomingFutureStarts = futureStarts(pkg.nextRoster, remainingEvents, rules, inP.id);
              const outgoingFutureStarts = futureStarts(roster, remainingEvents, rules, outP.id);
              const shareGain = Number((pkg.pointsGain / 2).toFixed(1));
              const tr = {
                event,
                eventLabel: eventLabel(event),
                from: outP,
                to: inP,
                gain: pkg.pointsGain / 2,
                order: transfers.length + 1,
                paid: false,
                cost: 0,
                kind: 'package',
                packageTotalGain: Number(pkg.pointsGain.toFixed(1)),
                packagePartner: pIdx === 0 ? `${playerLabelOf(pkg.outB)} → ${playerLabelOf(pkg.inB)}` : `${playerLabelOf(pkg.outA)} → ${playerLabelOf(pkg.inA)}`,
                outgoingEarnedStarts: previouslyEarnedStarts,
                incomingFutureStarts,
                outgoingFutureStarts,
                slotStartsBefore: previouslyEarnedStarts + outgoingFutureStarts,
                slotStartsAfter: previouslyEarnedStarts + incomingFutureStarts,
                weekSlotsBefore: priorSlots + before.slots,
                weekSlotsAfter: priorSlots + pkg.after.slots,
                weekFullDaysBefore: previousFullDays + before.fullDays,
                weekFullDaysAfter: previousFullDays + pkg.after.fullDays,
                addedSlots: pkg.slotsGain,
                addedFullDays: pkg.coverageGain,
                addedPoints: pIdx === 1 ? Number(pkg.pointsGain.toFixed(1)) : shareGain,
              };
              transfers.push(tr);
              dayTransfers.push(tr);
              acquiredThisWeek.add(String(inP.id));
            }
            roster = pkg.nextRoster;
            moneyBank = pkg.nextBank;
            cumulativeValueLoss += pkg.addedLoss;
            available -= 2;
            continue;
          }
        }

        if (!best) break;
        const event = week.events[dayIndex];
        const completedDays = dayIndex ? daily.slice(-dayIndex) : [];
        const previouslyEarnedStarts = completedDays.filter(day => day.starters.some(player => String(player.id) === String(best.outgoing.id))).length;
        const priorSlots = completedDays.reduce((sum, day) => sum + day.starters.length, 0);
        const previousFullDays = completedDays.filter(day => day.full).length;
        const incomingFutureStarts = futureStarts(best.nextRoster, remainingEvents, rules, best.incoming.id);
        const outgoingFutureStarts = futureStarts(roster, remainingEvents, rules, best.outgoing.id);
        const transfer = {
          event, eventLabel: eventLabel(event),
          from: best.outgoing, to: best.incoming, gain: best.pointsGain, order: transfers.length + 1,
          paid: best.transferCost > 0, cost: best.transferCost,
          kind: best.coverRank ? 'cover' : 'normal',
          valueLoss: best.valueLoss ?? 0,
          outgoingEarnedStarts: previouslyEarnedStarts, incomingFutureStarts, outgoingFutureStarts,
          slotStartsBefore: previouslyEarnedStarts + outgoingFutureStarts,
          slotStartsAfter: previouslyEarnedStarts + incomingFutureStarts,
          weekSlotsBefore: priorSlots + best.before.slots,
          weekSlotsAfter: priorSlots + best.after.slots,
          weekFullDaysBefore: previousFullDays + best.before.fullDays,
          weekFullDaysAfter: previousFullDays + best.after.fullDays,
          addedSlots: best.after.slots - best.before.slots,
          addedFullDays: best.after.fullDays - best.before.fullDays,
          addedPoints: Number(best.pointsGain.toFixed(1)),
        };
        transfers.push(transfer);
        dayTransfers.push(transfer);
        roster = best.nextRoster;
        moneyBank = best.nextMoneyBank;
        penalty += best.transferCost;
        cumulativeValueLoss += best.valueLoss ?? 0;
        acquiredThisWeek.add(String(best.incoming.id));
        if (best.transferCost > 0) { paidUsed++; paidThisWeek++; } else available--;
      }
      daily.push({ ...lineupForDay(roster, week.events[dayIndex], rules), transfers: dayTransfers, roster: roster.map(player => ({ ...player })), penaltySoFar: penalty, moneyBankAfter: moneyBank, wildcard: wildcardInfo && wildcardInfo.dayIndex === horizonIndex - 1 ? trimWildcard(wildcardInfo) : null });
    }
    const used = availableAtStart - available;
    const coverUsed = transfers.filter(item => item.kind === 'cover').length;
    const packageUsed = transfers.filter(item => item.kind === 'package').length;
    weekly.push({
      key: week.key, name: week.name, events: week.events, targets: [], transfers, available: availableAtStart, used, remaining: available,
      paidThisWeek, nextWeekAvailable: perWeekQuota, coverUsed, packageUsed,
      exhausted: available === 0, hasFuture: horizonIndex < events.length,
      fullDays: daily.slice(-week.events.length).filter(day => day.full).length,
      appearances: daily.slice(-week.events.length).reduce((sum, day) => sum + day.starters.length, 0),
    });
  }

  let allStar = null;
  if (useAllStar) {
    const starterSlots = number(rules.squadPlay, 5);
    const gaps = daily.map((day, index) => ({ day, index }))
      .filter(item => item.day.starters.length < starterSlots)
      .sort((a, b) => a.day.starters.length - b.day.starters.length || a.day.points - b.day.points)
      .slice(0, MAX_ALLSTAR_CANDIDATES);
    for (const { day, index } of gaps) {
      const wallet = day.roster.reduce((sum, player) => sum + number(player.sellingPrice, number(player.cost)), 0) + number(day.moneyBankAfter, 0);
      const evaluation = evaluateAllStar(data, day.roster, day.event, rules, wallet, starterSlots);
      if (!evaluation) continue;
      const gain = evaluation.after.points - day.points;
      if (gain < ALLSTAR_MIN_GAIN) continue;
      if (!allStar || gain > allStar.gain) allStar = { index, day, evaluation, wallet, gain };
    }
  }
  if (allStar) {
    const { day, index, evaluation, wallet } = allStar;
    const points = Number(evaluation.after.points.toFixed(1));
    const before = Number(day.points.toFixed(1));
    const label = eventLabel(day.event);
    day.allStar = {
      eventLabel: label, dayIndex: index, deadline: day.event?.deadline ?? null,
      pointsBefore: before, pointsAfter: points, gain: Number((points - before).toFixed(1)),
      startersBefore: day.starters.length,
      wallet, spend: evaluation.rental.spend,
      kept: day.roster.filter(player => evaluation.rental.roster.some(item => String(item.id) === String(player.id))).length,
      lineup: evaluation.after.players.map(player => ({
        id: player.id, name: player.fullName || player.web_name || player.name, team: player.team,
        cost: Number(player.cost), position: player.position, photoUrl: player.photoUrl ?? null,
        projection: Number(number(player.projected).toFixed(1)),
      })),
    };
    day.points = points;
    day.starters = evaluation.after.players.map(player => ({
      id: player.id, name: player.fullName || player.web_name || player.name, team: player.team, cost: player.cost,
      position: player.position, photoUrl: player.photoUrl ?? null,
      projection: Number(number(player.projected).toFixed(1)), locked: false, rental: true,
    }));
    day.missing = 0; day.full = true;
    let cursor = 0;
    for (const week of weekly) {
      const slice = daily.slice(cursor, cursor + week.events.length);
      week.fullDays = slice.filter(item => item.full).length;
      week.appearances = slice.reduce((sum, item) => sum + item.starters.length, 0);
      cursor += week.events.length;
    }
  }
  const targets = summarizeTeams(data, startingRoster, events);
  for (let index = 0; index < weekly.length; index++) {
    weekly[index].targets = targets[index]?.targets ?? [];
    weekly[index].allTeamGames = targets[index]?.allTeamGames ?? {};
  }
  const unmet = {
    want: [...must].filter(id => !roster.some(player => String(player.id) === id)),
    avoid: roster.filter(player => avoid.has(String(player.id))).map(player => String(player.id)),
  };
  return {
    daily, weekly, roster, moneyBank, penalty, paidUsed, cumulativeValueLoss,
    allStar: allStar ? { ...allStar.day.allStar } : null,
    wildcard: wildcardInfo ? trimWildcard(wildcardInfo) : null,
    unmet,
    startMoneyBank: initialMoneyBank == null ? Math.max(0, number(rules.budget, 1000) - startingRoster.reduce((sum, player) => sum + number(player.cost), 0)) : number(initialMoneyBank),
  };
}

function wildcardCandidates(data, events) {
  const windows = (data.chips ?? []).filter(chip => chip.name === 'wildcard');
  if (!windows.length) return [];
  const inWindow = id => windows.some(window => Number(id) >= Number(window.startEvent) && Number(id) <= Number(window.stopEvent));
  const candidates = [];
  const seenWeeks = new Set();
  events.forEach((event, index) => {
    const week = fantasyWeekKey(event);
    const isWeekStart = !seenWeeks.has(week);
    seenWeeks.add(week);
    if (!inWindow(event.id)) return;
    if (isWeekStart || index === 0) candidates.push(index);
  });
  return candidates.slice(0, MAX_WILDCARD_CANDIDATES);
}

function unmetCount(plan) {
  const unmet = plan?.unmet;
  if (!unmet) return 0;
  return (unmet.want?.length ?? 0) + (unmet.avoid?.length ?? 0);
}

function preferPlan(candidate, current) {
  const left = unmetCount(candidate), right = unmetCount(current);
  if (left !== right) return left < right;
  return planNetPoints(candidate) > planNetPoints(current);
}

/**
 * 保持 4 套策略各自的鲜明个性：
 * score 仅与「同为 score 但零付费换人」做对照（防止付费扣分陷入贪心局部次优），
 * 不再吞并 steady，确保用户在账号模式下也能对比「激进冲分 vs 稳健排满 vs 赛程拉满 vs 保值留钱」！
 */
function runTransferTracks(data, startingRoster, events, rules, lockedIds, runnerOptions, modeKey) {
  const paidCap = number(runnerOptions.paidLimit, DEFAULT_PAID_LIMIT);
  let plan = planDailyTransfers(data, startingRoster, events, rules, lockedIds, { ...runnerOptions, mode: modeKey });
  if (modeKey === 'score' && paidCap > 0) {
    const freeOnly = planDailyTransfers(data, startingRoster, events, rules, lockedIds, { ...runnerOptions, mode: 'score', paidLimit: 0 });
    if (preferPlan(freeOnly, plan)) plan = freeOnly;
  }
  return plan;
}

function planWildcard(data, startingRoster, events, rules, lockedIds, runnerOptions, mode, pinnedIndex = -1) {
  const pinned = Number.isInteger(pinnedIndex) && pinnedIndex >= 0;
  const candidates = pinned ? [pinnedIndex] : wildcardCandidates(data, events);
  if (!candidates.length) return { evaluated: false, candidates: 0, pinned, options: [], best: null };
  const options = [];
  let best = null;
  for (const dayIndex of candidates) {
    let plan;
    try {
      plan = runTransferTracks(data, startingRoster, events, rules, lockedIds, { ...runnerOptions, wildcardDay: dayIndex, wildcardForce: pinned }, mode);
    } catch { continue; }
    if (!plan.wildcard) continue;
    const netPoints = planNetPoints(plan);
    options.push({ dayIndex, netPoints: Number(netPoints.toFixed(1)), eventLabel: plan.wildcard.eventLabel ?? null, unmet: unmetCount(plan) });
    if (!best || preferPlan(plan, best.plan)) best = { dayIndex, netPoints, plan };
  }
  return { evaluated: true, candidates: candidates.length, pinned, options, best };
}

function planNetPoints(plan) {
  const points = plan.daily.reduce((sum, day) => sum + day.points, 0);
  return points - number(plan.penalty, 0);
}

function uniquePlayers(ids, label) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  if (list.length > MAX_SPECIFIED_PLAYERS) throw new Error(`${label}球员最多 ${MAX_SPECIFIED_PLAYERS} 人（当前 ${list.length} 人），请先取消几个。`);
  return list;
}

function playerLabelOf(player) {
  return player?.fullName || player?.webName || player?.web_name || player?.name || `球员 ${player?.id ?? ''}`;
}

/** 提取「下一截止日 · 立即行动卡片」所需的结构化指令 */
function buildNextActionSummary(transferPlan, firstWeekQuota) {
  const firstDay = transferPlan?.daily?.[0];
  if (!firstDay) return null;
  const event = firstDay.event;
  const label = eventLabel(event);
  const transfers = (firstDay.transfers ?? []).map(tr => ({
    from: { id: tr.from.id, name: playerLabelOf(tr.from), team: tr.from.team, cost: tr.from.sellingPrice ?? tr.from.cost, photoUrl: tr.from.photoUrl ?? null },
    to: { id: tr.to.id, name: playerLabelOf(tr.to), team: tr.to.team, cost: tr.to.cost, photoUrl: tr.to.photoUrl ?? null },
    paid: tr.paid,
    cost: tr.cost,
    kind: tr.kind,
    addedPoints: tr.addedPoints,
  }));
  const ftSpentToday = transfers.filter(t => !t.paid).length;
  let actionType = 'hold';
  if (firstDay.wildcard) actionType = 'wildcard';
  else if (firstDay.allStar) actionType = 'allstar';
  else if (transfers.length > 0) actionType = 'transfer';

  return {
    eventId: event?.id ?? null,
    eventLabel: label,
    eventName: event?.name ?? label,
    deadline: event?.deadline ?? null,
    actionType,
    transfers,
    wildcard: firstDay.wildcard ?? null,
    allStar: firstDay.allStar ?? null,
    starters: firstDay.starters ?? [],
    bench: firstDay.bench ?? [],
    expectedPoints: firstDay.points,
    full: firstDay.full,
    ftBefore: firstWeekQuota,
    ftAfter: Math.max(0, firstWeekQuota - ftSpentToday),
    moneyBankAfter: firstDay.moneyBankAfter ?? transferPlan.moneyBank,
  };
}

export function buildFantasyPlans(data, {
  lockedIds = [], budget = data.rules.budget, startEventId = null, endEventId = null,
  eventCount = null, wildcardEventId = null,
  firstWeekFreeTransfers = null, initialRoster = null, moneyBank = null,
  ftThreshold = DEFAULT_FT_THRESHOLD, paidThreshold = DEFAULT_PAID_THRESHOLD,
  paidLimit = DEFAULT_PAID_LIMIT, useWildcard = false, useAllStar = true,
  wantIds = [], avoidIds = [],
} = {}) {
  projector = createProjector(data);
  allStarCache.clear();
  const wanted = uniquePlayers(wantIds, '「想要」');
  const avoided = uniquePlayers(avoidIds, '「不要」');
  const playerOf = id => data.players.find(player => String(player.id) === String(id));
  const missing = [...wanted, ...avoided].filter(id => !playerOf(id));
  if (missing.length) throw new Error(`指定球员里有 ${missing.length} 人不在当前球员库中，请刷新数据后重新选择。`);
  const contradiction = wanted.filter(id => avoided.includes(id));
  if (contradiction.length) throw new Error(`「${playerLabelOf(playerOf(contradiction[0]))}」同时出现在「想要」和「不要」列表里，请先取消其中一个。`);
  const lockSet = new Set(lockedIds.map(String));
  const lockedConflict = avoided.filter(id => lockSet.has(String(id)));
  if (lockedConflict.length) throw new Error(`「${playerLabelOf(playerOf(lockedConflict[0]))}」被列为「不要」，却还在锁定保留列表里，请先取消锁定。`);

  const wantPlayers = wanted.map(playerOf).filter(Boolean);
  if (wantPlayers.reduce((sum, player) => sum + number(player.cost), 0) > number(budget, data.rules.budget)) {
    throw new Error('「想要」的球员身价合计已超过总预算，请减少人数或调高预算。');
  }
  const wantTeams = new Map();
  for (const player of wantPlayers) wantTeams.set(String(player.team), (wantTeams.get(String(player.team)) ?? 0) + 1);
  const teamOverflow = [...wantTeams].find(([, count]) => count > number(data.rules.teamLimit, 2));
  if (teamOverflow) {
    const name = data.teams?.find(item => String(item.id) === teamOverflow[0]);
    throw new Error(`「想要」的球员里，${name ? `${name.shortName} ${name.name}` : `球队 ${teamOverflow[0]}`} 占了 ${teamOverflow[1]} 人，超过每队最多 ${data.rules.teamLimit} 人的规则。`);
  }
  const wantPositions = new Map();
  for (const player of wantPlayers) wantPositions.set(String(player.position), (wantPositions.get(String(player.position)) ?? 0) + 1);
  const positionOverflow = Object.entries(data.rules.squadByPosition ?? {})
    .find(([position, limit]) => (wantPositions.get(String(position)) ?? 0) > number(limit, 5));
  if (positionOverflow) {
    const name = data.rules.positionRules?.[String(positionOverflow[0])]?.name ?? '该位置';
    throw new Error(`「想要」的球员里 ${name} 占了 ${wantPositions.get(String(positionOverflow[0]))} 人，超过阵容上限 ${positionOverflow[1]} 人。`);
  }

  const avoidSet = new Set(avoided.map(String));
  const scope = avoidSet.size ? { ...data, players: data.players.filter(player => !avoidSet.has(String(player.id))) } : data;
  if (scope.players.length !== data.players.length) projector = createProjector(scope);

  const effectiveLocks = [...new Set([...lockedIds.map(String), ...wanted])];
  if (effectiveLocks.length > number(data.rules.squadSize, 10)) {
    throw new Error(`锁定保留 ${lockedIds.length} 人 + 想要 ${wantPlayers.length} 人，去重后共 ${effectiveLocks.length} 人，超过 ${data.rules.squadSize} 人的阵容上限。`);
  }

  const idOf = value => (value == null || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null));
  const startId = idOf(startEventId) ?? number(data.currentEvent, 0);
  const endId = idOf(endEventId);
  const limit = eventCount == null ? MAX_FUTURE_EVENTS : clamp(number(eventCount, MAX_FUTURE_EVENTS), 1, MAX_FUTURE_EVENTS);
  let events = data.events.filter(event => Number(event.id) >= startId);
  if (endId != null) events = events.filter(event => Number(event.id) <= endId);
  events = events.slice(0, limit);
  if (!events.length) throw new Error('没有找到可用的未来赛程：所选结束比赛日早于起算日，请重新选择规划窗口。');

  const wildcardId = idOf(wildcardEventId);
  const pinnedWildcardIndex = wildcardId == null ? -1 : events.findIndex(event => Number(event.id) === wildcardId);
  if (wildcardId != null && pinnedWildcardIndex < 0) {
    throw new Error(`指定的野卡开卡日（event ${wildcardId}）不在当前规划窗口内，请调整起算日/结束日，或把野卡改成「自动挑最优」。`);
  }
  const paidCap = Math.max(0, Math.min(MAX_PAID_TRANSFERS_PER_WEEK, number(paidLimit, DEFAULT_PAID_LIMIT)));
  const options = { ...data.rules, budget: number(budget, data.rules.budget), paidLimit: paidCap };
  const firstWeekQuota = firstWeekFreeTransfers == null
    ? number(data.rules.freeTransfersPerWeek, FREE_TRANSFERS_PER_WEEK)
    : clamp(number(firstWeekFreeTransfers, FREE_TRANSFERS_PER_WEEK), 0, FREE_TRANSFERS_PER_WEEK);
  const wildcardRequested = useWildcard === true;
  const modes = [
    { key: 'score', title: '得分优先（推荐）', description: '最大化整段窗口预测净得分：支持同日 2-for-2 一降一升凑超巨与高回报付费换人，允许为总分放弃边缘席位。' },
    { key: 'steady', title: '稳健排满', description: '优先消灭缺人比赛日、尽量每天排满 5 人首发；全程 0 扣分换人，只用免费 FT 稳步调仓。' },
    { key: 'games', title: '赛程拉满', description: '优先最大化总首发出场人次，主动轮转吃满每周 4–5 场黄金赛程球队，抗突发轮休能力最强。' },
    { key: 'budget', title: '保值机动', description: '强力保护已涨价锁价核心（避免卖出亏损 50% 涨幅），并在银行保留 $3.0+ 机动资金应对后续机会。' },
  ];
  const plans = [];
  const seen = new Set();
  const accountRoster = Array.isArray(initialRoster) ? initialRoster : null;
  for (const mode of modes) {
    const alternatives = accountRoster
      ? [{ roster: accountRoster.map(player => ({ ...player, ppg: playerProjection(player) })), metrics: evaluate(accountRoster, events, options, options.budget) }]
      : optimize(scope.players, effectiveLocks, events, options, mode.key);
    const result = alternatives.find(option => accountRoster || !seen.has(option.roster.map(player => String(player.id)).sort().join(','))) ?? alternatives[0];
    if (!result) continue;
    if (!accountRoster) seen.add(result.roster.map(player => String(player.id)).sort().join(','));
    const runnerOptions = {
      initialMoneyBank: accountRoster ? moneyBank : null, mode: mode.key, ftThreshold, paidThreshold,
      paidLimit: paidCap,
      firstWeekFreeTransfers: firstWeekQuota,
      buildDayFree: !accountRoster,
      useAllStar: useAllStar !== false,
      mustIds: wanted,
      avoidIds: avoided,
    };
    let transferPlan = runTransferTracks(scope, result.roster, events, options, effectiveLocks, runnerOptions, mode.key);
    let wildcard = { evaluated: false, candidates: 0, best: null, adopted: false, gain: 0, requested: wildcardRequested };
    if (wildcardRequested && (mode.key === 'score' || mode.key === 'steady')) {
      const evaluation = planWildcard(scope, result.roster, events, options, effectiveLocks, runnerOptions, mode.key, pinnedWildcardIndex);
      const baseNet = planNetPoints(transferPlan);
      const bestNet = evaluation.best?.netPoints ?? null;
      wildcard = {
        ...evaluation, requested: true, pinned: pinnedWildcardIndex >= 0,
        pinnedEventId: wildcardId,
        baseNet: Number(baseNet.toFixed(1)),
        bestNet: bestNet == null ? null : Number(bestNet.toFixed(1)),
        gain: bestNet == null ? 0 : Number((bestNet - baseNet).toFixed(1)),
        adopted: false,
      };
      const adoptByConstraint = Boolean(evaluation.best) && unmetCount(evaluation.best.plan) < unmetCount(transferPlan);
      wildcard.adopted = Boolean(evaluation.best) && (wildcard.pinned || wildcard.gain > 0 || adoptByConstraint);
      wildcard.reason = !wildcard.adopted ? null
        : wildcard.pinned ? 'pinned'
          : (adoptByConstraint && wildcard.gain <= 0 ? 'constraint' : 'gain');
      if (wildcard.adopted) transferPlan = evaluation.best.plan;
    }
    const appearances = transferPlan.daily.reduce((sum, day) => sum + day.starters.length, 0);
    const fullDays = transferPlan.daily.filter(day => day.full).length;
    const points = transferPlan.daily.reduce((sum, day) => sum + day.points, 0);
    const rosterIds = new Set(transferPlan.roster.map(player => String(player.id)));
    const briefOf = player => ({
      id: String(player.id), name: playerLabelOf(player), team: String(player.team), cost: Number(player.cost),
      position: Number(player.position), photoUrl: player.photoUrl ?? null,
      projection: Number(playerHealthyProjection(player).toFixed(1)),
    });
    const constraints = (wanted.length || avoided.length) ? {
      want: wantPlayers.map(player => ({ ...briefOf(player), included: rosterIds.has(String(player.id)) })),
      avoid: avoided.map(id => playerOf(id)).filter(Boolean).map(player => ({ ...briefOf(player), excluded: !rosterIds.has(String(player.id)) })),
      unmet: transferPlan.unmet ?? { want: [], avoid: [] },
    } : null;
    plans.push({
      id: mode.key, title: mode.title, description: mode.description, modelVersion: MODEL_VERSION,
      cost: result.metrics.cost, budgetLeft: transferPlan.moneyBank,
      initial: { points: Number(result.metrics.points.toFixed(1)), fullDays: result.metrics.fullDays, appearances: result.metrics.fullSlots },
      value: transferPlan.roster.reduce((sum, player) => sum + number(player.sellingPrice, number(player.cost)), 0),
      moneyRemaining: transferPlan.moneyBank,
      valueLoss: Number(((transferPlan.cumulativeValueLoss ?? 0) / 10).toFixed(1)),
      appearances, fullDays, possibleDays: events.length,
      points: Number(points.toFixed(1)),
      transferCost: transferPlan.penalty,
      netPoints: Number((points - transferPlan.penalty).toFixed(1)),
      paidTransfers: transferPlan.paidUsed,
      paidLimit: paidCap,
      firstWeekFreeTransfers: firstWeekQuota,
      freeTransfersPerWeek: number(options.freeTransfersPerWeek, FREE_TRANSFERS_PER_WEEK),
      nextAction: buildNextActionSummary(transferPlan, firstWeekQuota),
      allStar: transferPlan.allStar ?? null,
      constraints,
      wildcard: {
        evaluated: wildcard.evaluated, candidates: wildcard.candidates, requested: wildcard.requested,
        pinned: wildcard.pinned === true, pinnedEventId: wildcard.pinnedEventId ?? null,
        adopted: wildcard.adopted, gain: wildcard.gain, reason: wildcard.reason ?? null,
        options: (wildcard.options ?? []).map(option => ({ ...option, gain: Number((option.netPoints - (wildcard.baseNet ?? option.netPoints)).toFixed(1)) })),
        baseNet: wildcard.baseNet ?? null, bestNet: wildcard.bestNet ?? null,
        suggestion: wildcard.best ? {
          dayIndex: wildcard.best.dayIndex,
          eventId: wildcard.best.plan.wildcard?.eventId ?? null,
          eventLabel: wildcard.best.plan.wildcard?.eventLabel ?? null,
          deadline: wildcard.best.plan.wildcard?.deadline ?? null,
          playable: wildcard.best.plan.wildcard
            ? { keep: wildcard.best.plan.wildcard.keep.length, sold: wildcard.best.plan.wildcard.sold.length, bought: wildcard.best.plan.wildcard.bought.length }
            : null,
        } : null,
      },
      wildcardDetail: transferPlan.wildcard ?? null,
      emptyDays: transferPlan.daily.filter(day => !day.full).length,
      roster: result.roster.map(player => ({ ...player, projection: Number(playerHealthyProjection(player).toFixed(1)) })),
      daily: transferPlan.daily,
      weekly: transferPlan.weekly,
    });
  }
  const first = events[0], last = events[events.length - 1];
  const planWindow = {
    startEventId: first?.id ?? null, endEventId: last?.id ?? null,
    startLabel: eventLabel(first), endLabel: eventLabel(last), days: events.length,
  };
  return { events, window: planWindow, plans, rules: options, scoring: data.scoring ?? null, modelVersion: MODEL_VERSION, updatedAt: data.updatedAt };
}

export { statLineFantasy };
