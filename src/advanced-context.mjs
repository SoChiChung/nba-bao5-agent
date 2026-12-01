import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOREBOX_PATH = path.join(ROOT, 'data', 'history-player', 'season-scoreboxes.json');

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const round = x => Math.round((x + Number.EPSILON) * 10) / 10;

let cachedScoreboxStore = { mtimeMs: 0, doc: null };

export function loadScoreboxStoreCached() {
  try {
    const stat = fs.statSync(SCOREBOX_PATH);
    if (cachedScoreboxStore.doc && cachedScoreboxStore.mtimeMs === stat.mtimeMs) {
      return cachedScoreboxStore.doc;
    }
    const doc = JSON.parse(fs.readFileSync(SCOREBOX_PATH, 'utf8'));
    cachedScoreboxStore = { mtimeMs: stat.mtimeMs, doc };
    return doc;
  } catch {
    return null;
  }
}

function isHardExcludedInjury(injury) {
  if (!injury) return false;
  const key = String(injury.key ?? '').toLowerCase();
  const label = String(injury.label ?? '');
  return Boolean(injury.hardExclude)
    || ['out', 'doubtful', 'questionable'].includes(key)
    || /缺阵|出战成疑|存疑|大概率缺阵/.test(label);
}

function injuryLookup(injuries, playerId) {
  const id = String(playerId);
  return injuries?.statuses?.[id]
    ?? (injuries?.restricted ?? []).find(x => String(x?.id) === id)
    ?? null;
}

/**
 * 构建指定比赛日（仅使用 game.date < dateKey 的已完成历史比赛，杜绝未来泄露）的四大高阶情境画像：
 * 1. 首发组合 & 球队老大在/不在双向趋势（Starting Lineup & Alpha Presence Trend）
 * 2. 个人背靠背表现趋势（Player-Specific B2B Trend）
 * 3. 分距赔率（让分深浅/大分差局）与球队预计胜负趋势（Spread & Win/Loss Game Script Trend）
 */
export function buildAdvancedContextForSlate({ dateKey, players = [], injuries = null, siteInjuries = false, scoredGames = [] }) {
  const byPlayerId = new Map();
  const store = loadScoreboxStoreCached();
  if (!store?.games || !store?.fnbaToBao5) return byPlayerId;

  const fnbaToBao5 = store.fnbaToBao5;
  const profiles = store.fnbaProfiles ?? {};
  const rosterById = new Map((players ?? []).map(p => [String(p.id), p]));

  // 今日各队让分盘口（负数 = 本队让分/热门，正数 = 本队受让/冷门）
  const teamSpreadToday = new Map();
  for (const g of scoredGames ?? []) {
    // getGameLines 产出 spreadValue & spreadText（如 "CHA -3.5" 或 "OKC -8.5"）或 international.spreadFromHome
    let spreadFromHome = null;
    if (Number.isFinite(Number(g?.spreadFromHome))) {
      spreadFromHome = Number(g.spreadFromHome);
    } else if (typeof g?.spreadText === 'string' && g.spreadText.trim()) {
      const m = g.spreadText.trim().match(/^([A-Z]{2,4})\s*([+-]?\d+(?:\.\d+)?)/i);
      if (m) {
        const teamCode = m[1].toUpperCase();
        const val = Number(m[2]);
        if (Number.isFinite(val)) {
          // 若写的是 "OKC -8.5" 且 OKC 是客队，则主队视角 spreadFromHome = +8.5
          if (teamCode === g.home) spreadFromHome = val;
          else if (teamCode === g.away) spreadFromHome = -val;
        }
      }
    }
    if (spreadFromHome != null && Number.isFinite(spreadFromHome)) {
      teamSpreadToday.set(g.home, spreadFromHome);
      teamSpreadToday.set(g.away, -spreadFromHome);
    }
  }

  // 按时间排序严格早于 dateKey 的所有本赛季比赛
  const pastGames = Object.values(store.games)
    .filter(g => g?.date && g.date < dateKey && Array.isArray(g.players))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.gameId).localeCompare(String(b.gameId)));
  if (!pastGames.length) return byPlayerId;

  // 记录每支球队的历史比赛日期序列（用于精确判定某场历史比赛是否为该队的背靠背）
  const teamGameDates = new Map();
  for (const g of pastGames) {
    for (const t of [g.away, g.home]) {
      if (!teamGameDates.has(t)) teamGameDates.set(t, []);
      const arr = teamGameDates.get(t);
      if (arr.at(-1) !== g.date) arr.push(g.date);
    }
  }
  const isTeamB2BOnDate = (team, d) => {
    const arr = teamGameDates.get(team);
    if (!arr) return false;
    const idx = arr.indexOf(d);
    if (idx <= 0) return false;
    const diffDays = Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${arr[idx - 1]}T00:00:00Z`)) / 86_400_000);
    return diffDays === 1;
  };

  // 聚合每位 BAO5 球员的逐场高阶记录
  const playerRecords = new Map();
  for (const g of pastGames) {
    const awayStarterBao5Ids = (g.awayStarters ?? []).map(fid => fnbaToBao5[String(fid)]).filter(Boolean);
    const homeStarterBao5Ids = (g.homeStarters ?? []).map(fid => fnbaToBao5[String(fid)]).filter(Boolean);
    const awayAllBao5Ids = new Set(g.players.filter(p => p.team === g.away && p.minutes > 0).map(p => fnbaToBao5[String(p.fnbaId)]).filter(Boolean));
    const homeAllBao5Ids = new Set(g.players.filter(p => p.team === g.home && p.minutes > 0).map(p => fnbaToBao5[String(p.fnbaId)]).filter(Boolean));

    for (const entry of g.players) {
      const bao5Id = fnbaToBao5[String(entry.fnbaId)];
      if (!bao5Id || entry.minutes <= 0) continue;
      const starters = entry.team === g.away ? awayStarterBao5Ids : homeStarterBao5Ids;
      const activeSet = entry.team === g.away ? awayAllBao5Ids : homeAllBao5Ids;
      const starterNames = (entry.team === g.away ? g.awayStarters : g.homeStarters)
        .map(fid => {
          const bid = fnbaToBao5[String(fid)];
          return rosterById.get(bid)?.name ?? profiles[String(fid)]?.nameCnSite ?? String(fid);
        });
      if (!playerRecords.has(bao5Id)) playerRecords.set(bao5Id, []);
      playerRecords.get(bao5Id).push({
        date: g.date,
        team: entry.team,
        opp: entry.opp,
        starter: Boolean(entry.starter),
        minutes: Number(entry.minutes),
        bao5: Number(entry.bao5Points),
        dream: Number(entry.dreamPoints),
        won: Boolean(entry.won),
        margin: Number(entry.margin), // 正为本队净胜分，负为净负分
        b2b: isTeamB2BOnDate(entry.team, g.date),
        starters,
        starterKey: [...starters].sort().join('|'),
        starterLabel: starterNames.join(' / '),
        activeSet,
      });
    }
  }

  // 识别每支球队的头号核心（Alpha：场均 BAO5 >= 36 且出场 >= 5 场，按场均最高选取前 1-2 位超巨/核心）
  const teamAlphas = new Map();
  for (const [pid, recs] of playerRecords) {
    if (recs.length < 5) continue;
    const latestTeam = String(rosterById.get(pid)?.team ?? recs.at(-1)?.team ?? '').toUpperCase();
    if (!latestTeam) continue;
    const teamRecs = recs.filter(r => r.team === latestTeam);
    if (teamRecs.length < 5) continue;
    const avg = teamRecs.reduce((s, r) => s + r.bao5, 0) / teamRecs.length;
    if (avg < 36) continue;
    const name = rosterById.get(pid)?.name ?? pid;
    const inj = siteInjuries ? injuryLookup(injuries, pid) : null;
    const outToday = isHardExcludedInjury(inj);
    if (!teamAlphas.has(latestTeam)) teamAlphas.set(latestTeam, []);
    teamAlphas.get(latestTeam).push({ id: pid, name, avg, games: teamRecs.length, outToday, injuryLabel: inj?.label ?? null });
  }
  for (const list of teamAlphas.values()) {
    list.sort((a, b) => b.avg - a.avg);
  }

  // 今日各队预计健康可打的主力集合（用于对比常规首发搭档重合度）
  const healthyStartersByTeam = new Map();
  for (const [pid, recs] of playerRecords) {
    const team = String(rosterById.get(pid)?.team ?? recs.at(-1)?.team ?? '').toUpperCase();
    if (!team) continue;
    const inj = siteInjuries ? injuryLookup(injuries, pid) : null;
    if (isHardExcludedInjury(inj)) continue;
    const recent = recs.slice(-6);
    const startRate = recent.length ? recent.filter(r => r.starter).length / recent.length : 0;
    if (startRate >= 0.5) {
      if (!healthyStartersByTeam.has(team)) healthyStartersByTeam.set(team, new Set());
      healthyStartersByTeam.get(team).add(pid);
    }
  }

  // 为每位球员生成四大高阶趋势结论
  for (const [pid, allRecs] of playerRecords) {
    const team = String(rosterById.get(pid)?.team ?? allRecs.at(-1)?.team ?? '').toUpperCase();
    const recs = allRecs.filter(r => r.team === team);
    if (recs.length < 4) continue;

    const overallAvg = recs.reduce((s, r) => s + r.bao5, 0) / recs.length;
    if (overallAvg <= 5) continue;
    const recent6 = recs.slice(-6);
    const recent6Avg = recent6.reduce((s, r) => s + r.bao5, 0) / recent6.length;
    const starterRate = recs.filter(r => r.starter).length / recs.length;

    const alphas = (teamAlphas.get(team) ?? []).filter(a => a.id !== pid);
    const primaryAlpha = alphas[0] ?? null;

    // ── 1. 首发组合 & 老大在/不在双向趋势 ──
    let lineupTakeoverBoost = 0;      // 老大今日缺阵时的球权接管正向趋势（0 ~ +0.16，注意会在 model.mjs 中扣除已给的 minutesFactor 避免双算）
    let recentDilutionFactor = 1;     // 老大今日回归时对近 6 场虚高样本的回调（0.90 ~ 1.0）
    let comboSynergyFactor = 1;       // 常规首发搭档协同微调（0.97 ~ 1.03）
    let alphaOutTakeover = false;
    let lineupNote = null;

    // 统计各套首发五人组表现
    const comboStats = new Map();
    for (const r of recs) {
      if (!r.starter || !r.starterKey) continue;
      const cur = comboStats.get(r.starterKey) ?? { count: 0, sum: 0, label: r.starterLabel, ids: r.starters };
      cur.count++;
      cur.sum += r.bao5;
      comboStats.set(r.starterKey, cur);
    }
    const combos = [...comboStats.values()].map(c => ({ ...c, avg: c.sum / c.count })).sort((a, b) => b.avg - a.avg);
    const topCombo = combos[0] ?? null;

    // 检查是否存在核心缺阵（可能不止头号核心，看队内场均 >=36 的核心谁今天缺阵/回归）
    const outAlpha = alphas.find(a => a.outToday) ?? null;
    const activeAlphas = alphas.filter(a => !a.outToday);

    if (outAlpha) {
      // 场景 1：今日核心老大缺阵！（如今天文班亚马 Out 时的卡斯尔）
      const withA = recs.filter(r => r.activeSet.has(outAlpha.id)).map(r => r.bao5);
      const withoutA = recs.filter(r => !r.activeSet.has(outAlpha.id)).map(r => r.bao5);
      if (withoutA.length >= 1 && withA.length >= 3) {
        const avgWith = withA.reduce((s, v) => s + v, 0) / withA.length;
        const avgWithout = withoutA.reduce((s, v) => s + v, 0) / withoutA.length;
        if (avgWithout > avgWith * 1.08 && avgWith > 12) {
          const shrink = withoutA.length / (withoutA.length + 2.2);
          lineupTakeoverBoost = clamp((avgWithout / avgWith - 1) * shrink, 0, 0.22);
          alphaOutTakeover = lineupTakeoverBoost >= 0.04;
          lineupNote = `首发/核心缺阵爆发趋势：${outAlpha.name}今日缺阵，此前无其同场的 ${withoutA.length} 场均分 ${round(avgWithout)}（同场 ${withA.length} 场均分 ${round(avgWith)}，趋势 +${Math.round((avgWithout / avgWith - 1) * 100)}%）`;
        }
      } else if (withoutA.length === 0 && outAlpha.avg >= 46 && starterRate >= 0.7 && overallAvg >= 26) {
        // 超巨首次缺阵且无历史缺阵样本时，给同队主力首发温和先验接管趋势 +5%
        lineupTakeoverBoost = 0.05;
        alphaOutTakeover = true;
        lineupNote = `核心缺阵先验球权接管：头号核心 ${outAlpha.name}（场均 ${round(outAlpha.avg)} 分）今日缺阵，本季尚无其缺阵样本，作为主力首发预估球权小幅上浮`;
      }
    }

    if (!outAlpha && activeAlphas.length) {
      // 场景 2：今日球队老大健康出战！（如乔治在塔图姆回归后 / 卡斯尔在文班回归后）
      let bestDilution = null;
      for (const alpha of activeAlphas) {
        const missedIn6 = recent6.filter(r => !r.activeSet.has(alpha.id)).length;
        if (missedIn6 < 1) continue;
        const withA = recs.filter(r => r.activeSet.has(alpha.id)).map(r => r.bao5);
        const withoutA = recs.filter(r => !r.activeSet.has(alpha.id)).map(r => r.bao5);
        if (withA.length < 3 || withoutA.length < 1) continue;
        const avgWith = withA.reduce((s, v) => s + v, 0) / withA.length;
        const avgWithout = withoutA.reduce((s, v) => s + v, 0) / withoutA.length;
        if (!(avgWithout > avgWith && avgWith > 10)) continue;
        const inflation = (missedIn6 / 6) * (avgWithout - avgWith) / Math.max(15, recent6Avg);
        if (inflation >= 0.02 && (!bestDilution || inflation > bestDilution.inflation)) {
          bestDilution = {
            alphaName: alpha.name,
            missedIn6,
            withoutCount: withoutA.length,
            avgWith: round(avgWith),
            avgWithout: round(avgWithout),
            inflation,
            factor: Number(clamp(1 - inflation * 0.65, 0.90, 1).toFixed(3)),
          };
        }
      }
      if (bestDilution) {
        recentDilutionFactor = bestDilution.factor;
        lineupNote = `首发组合球权回归校验：此前无 ${bestDilution.alphaName} 的 ${bestDilution.withoutCount} 场小样本均分达 ${bestDilution.avgWithout}（同场均分 ${bestDilution.avgWith}），今日 ${bestDilution.alphaName} 健康在列，近 6 场信号回调 ${Math.round((recentDilutionFactor - 1) * 100)}%`;
      } else if (topCombo && topCombo.count <= 2 && primaryAlpha && !topCombo.ids.includes(primaryAlpha.id) && topCombo.avg > overallAvg * 1.18) {
        // 即使不在近 6 场，若最高分首发组合仅打 1-2 场且当时老大不在，也在说明中提示不外推该异常高分组合
        lineupNote = `首发组合观察：最高分首发组合（${topCombo.count} 场均 ${round(topCombo.avg)} 分）发生在无 ${primaryAlpha.name} 期间，今日核心在列，按常规同场基准评估`;
      }
    }

    // 常规首发搭档协同趋势（仅在样本 >= 3 场且与今日可用主力高度匹配时做 ±3% 内微调）
    const healthySet = healthyStartersByTeam.get(team);
    if (healthySet && combos.length) {
      const matchingRegular = combos.find(c => c.count >= 3 && c.ids.filter(id => healthySet.has(id)).length >= 4);
      if (matchingRegular) {
        const rel = matchingRegular.avg / overallAvg - 1;
        if (Math.abs(rel) >= 0.05) {
          comboSynergyFactor = Number(clamp(1 + rel * 0.25, 0.97, 1.03).toFixed(3));
          if (!lineupNote) {
            lineupNote = `常规首发组合趋势：与今日预计主力搭档同发 ${matchingRegular.count} 场均分 ${round(matchingRegular.avg)}（相对个人均值 ${rel >= 0 ? '+' : ''}${Math.round(rel * 100)}%），协同微调 ${comboSynergyFactor >= 1 ? '+' : ''}${Math.round((comboSynergyFactor - 1) * 100)}%`;
          }
        }
      }
    }

    // ── 2. 个人背靠背表现趋势（Player-Specific B2B） ──
    const b2bRecs = recs.filter(r => r.b2b);
    const restRecs = recs.filter(r => !r.b2b);
    let customB2bFactor = null;
    let b2bNote = null;
    if (b2bRecs.length >= 2 && restRecs.length >= 3) {
      const b2bAvg = b2bRecs.reduce((s, r) => s + r.bao5, 0) / b2bRecs.length;
      const restAvg = restRecs.reduce((s, r) => s + r.bao5, 0) / restRecs.length;
      if (restAvg > 8) {
        const rawRatio = clamp(b2bAvg / restAvg, 0.78, 1.12);
        const w = b2bRecs.length / (b2bRecs.length + 4);
        customB2bFactor = Number(clamp(0.95 * (1 - w) + rawRatio * w, 0.91, 1.01).toFixed(3));
        b2bNote = `个人背靠背历史：本季 ${b2bRecs.length} 场 B2B 均分 ${round(b2bAvg)} vs 非 B2B ${round(restAvg)}`;
      }
    }

    // ── 3 & 4. 分距赔率（Spread）+ 球队胜负（Win/Loss）趋势 ──
    const spreadToday = teamSpreadToday.get(team) ?? null; // <0 本队让分热门，>0 本队受让冷门
    let gameScriptFactor = 1;
    let gameScriptNote = null;
    if (spreadToday != null && Number.isFinite(spreadToday)) {
      const winRecs = recs.filter(r => r.won);
      const lossRecs = recs.filter(r => !r.won);
      const blowoutRecs = recs.filter(r => Math.abs(r.margin) >= 12);
      let delta = 0;
      const notes = [];

      if (Math.abs(spreadToday) >= 4.5 && winRecs.length >= 3 && lossRecs.length >= 3) {
        const winAvg = winRecs.reduce((s, r) => s + r.bao5, 0) / winRecs.length;
        const lossAvg = lossRecs.reduce((s, r) => s + r.bao5, 0) / lossRecs.length;
        const favored = spreadToday < 0;
        const targetAvg = favored ? winAvg : lossAvg;
        const rel = targetAvg / overallAvg - 1;
        const strength = clamp((Math.abs(spreadToday) - 3) / 10, 0, 1);
        const contrib = clamp(rel * 0.20 * strength, -0.03, 0.03);
        if (Math.abs(contrib) >= 0.006) {
          delta += contrib;
          notes.push(`${favored ? `让分热门(${spreadToday})` : `受让(${spreadToday > 0 ? '+' : ''}${spreadToday})`}参考${favored ? `赢球均分 ${round(winAvg)}` : `输球均分 ${round(lossAvg)}`}`);
        }
      }

      if (Math.abs(spreadToday) >= 9.5 && blowoutRecs.length >= 3) {
        const blowoutAvg = blowoutRecs.reduce((s, r) => s + r.bao5, 0) / blowoutRecs.length;
        const relBlowout = blowoutAvg / overallAvg - 1;
        const contrib = clamp(relBlowout * 0.15, -0.025, 0.025);
        if (Math.abs(contrib) >= 0.005) {
          delta += contrib;
          notes.push(`大盘口分距参考大分差局均分 ${round(blowoutAvg)}`);
        }
      }

      if (Math.abs(delta) >= 0.006) {
        gameScriptFactor = Number(clamp(1 + delta, 0.96, 1.04).toFixed(3));
        gameScriptNote = `盘口分距与胜负趋势（${notes.join('；')}）：修正 ${gameScriptFactor >= 1 ? '+' : ''}${Math.round((gameScriptFactor - 1) * 100)}%`;
      }
    }

    byPlayerId.set(pid, {
      overallBao5Avg: round(overallAvg),
      sampleGames: recs.length,
      lineupTakeoverBoost: Number(lineupTakeoverBoost.toFixed(4)),
      recentDilutionFactor,
      comboSynergyFactor,
      alphaOutTakeover,
      customB2bFactor,
      b2bNote,
      gameScriptFactor,
      gameScriptNote,
      lineupNote,
      spreadToday,
    });
  }

  return byPlayerId;
}

/**
 * 构建每次阵容发生变动时的「思考轨迹与换人原因对比日志」
 * 用于回答“为什么上次有某球员、这次换成了别人”。
 */
export function buildLineupChangeDiff(prevIds = [], nextLineup = null, slate = null, triggerReason = 'update') {
  const oldSet = new Set((prevIds ?? []).map(String).filter(Boolean));
  const nextPlayers = nextLineup?.players ?? [];
  const nextIds = nextPlayers.map(p => String(p.id));
  const nextSet = new Set(nextIds);
  if (!oldSet.size || !nextIds.length) return null;

  const addedIds = nextIds.filter(id => !oldSet.has(id));
  const removedIds = [...oldSet].filter(id => !nextSet.has(id));
  if (!addedIds.length && !removedIds.length) return null;

  const playerMap = new Map([...(slate?.players ?? []), ...nextPlayers].map(p => [String(p.id), p]));

  const summarizePlayer = (id, isRemoved) => {
    const p = playerMap.get(String(id));
    if (!p) {
      return {
        id: String(id),
        name: `球员 ${id}`,
        energy: null,
        projected: 0,
        selectionScore: 0,
        status: '不在当日候选池',
        keyReason: '当日无比赛或不在活跃名单',
      };
    }
    const sc = p.scoreComponents ?? {};
    const tags = [];
    if (p.starterConfirmed === false) tags.push('赛前确认未首发');
    if (p.injury?.hardExclude) tags.push(`健康限制(${p.injury.label ?? '缺阵/存疑'})`);
    else if (p.injury?.label) tags.push(`伤病观察(${p.injury.label})`);
    if (p.noCurrentSeasonMinutes) tags.push('本季零出场');
    if (Number(sc.minutesFactor) > 1.01) tags.push(`替补分钟+${Math.round((sc.minutesFactor - 1) * 100)}%`);
    if (Number(sc.lineupContextFactor) > 1.01) tags.push(`核心缺阵球权+${Math.round((sc.lineupContextFactor - 1) * 100)}%`);
    if (Number(sc.starReturnFactor) < 0.99) tags.push(`核心回归回调${Math.round((sc.starReturnFactor - 1) * 100)}%`);
    if (sc.isBackToBack && Number(sc.b2bFactor) !== 1) tags.push(`背靠背${Math.round((sc.b2bFactor - 1) * 100)}%`);
    if (Number(sc.gameScriptFactor) && Number(sc.gameScriptFactor) !== 1) tags.push(`盘口胜负${sc.gameScriptFactor > 1 ? '+' : ''}${Math.round((sc.gameScriptFactor - 1) * 100)}%`);
    if (Number(p.valueBoost) > 0) tags.push(`低能量性价比+${Math.round(p.valueBoost * 100)}%`);
    const efficiency = Number(p.energy) > 0 ? round(Number(p.projected) / Number(p.energy)) : null;

    return {
      id: String(id),
      name: p.name ?? p.englishName ?? String(id),
      team: p.team ?? null,
      position: p.position === 'front' ? '前场' : '后场',
      energy: Number(p.energy ?? 0),
      projected: round(Number(p.projected ?? 0)),
      selectionScore: round(Number(p.selectionScore ?? p.projected ?? 0)),
      value: efficiency,
      status: p.healthLabel ?? '健康',
      keyReason: tags.length
        ? tags.join('、')
        : (isRemoved ? `性价比 ${efficiency ?? '—'} 低于新组合最优解` : `综合预计分 ${round(Number(p.projected ?? 0))} / 性价比 ${efficiency ?? '—'} 胜出`),
    };
  };

  const added = addedIds.map(id => summarizePlayer(id, false));
  const removed = removedIds.map(id => summarizePlayer(id, true));
  const prevExpected = round(
    [...oldSet].reduce((sum, id) => sum + Number(playerMap.get(id)?.projected ?? 0), 0),
  );
  const nextExpected = round(Number(nextLineup?.expected ?? nextPlayers.reduce((s, p) => s + Number(p.projected ?? 0), 0)));
  const netDelta = round(nextExpected - prevExpected);

  return {
    at: new Date().toISOString(),
    dateKey: slate?.dateKey ?? null,
    trigger: triggerReason,
    prevExpected,
    nextExpected,
    netDelta,
    added,
    removed,
    summary: `换入 ${added.map(p => `${p.name}(${p.energy}能量/${p.projected}分：${p.keyReason})`).join('、')}；换出 ${removed.map(p => `${p.name}(${p.energy}能量/${p.projected}分：${p.keyReason})`).join('、')}；总预期 ${netDelta >= 0 ? '+' : ''}${netDelta} 分`,
  };
}

export function appendLineupChangeLog(rootDir, entry) {
  if (!entry) return;
  try {
    const logPath = path.join(rootDir, 'data', 'bao5', 'bao1', 'lineup-changes.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
  } catch { /* non-fatal on read-only fs */ }
}
