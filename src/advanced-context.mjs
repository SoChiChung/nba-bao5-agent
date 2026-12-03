import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessPlayerInjury, evaluateStarReturnDilution, injuryForPlayer } from './model.mjs';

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

/**
 * 构建指定比赛日（仅使用 game.date < dateKey 的已完成历史比赛，杜绝未来泄露）的四大高阶情境画像：
 * 1. 首发组合 & 球队老大在/不在双向趋势（Starting Lineup & Alpha Presence Trend）
 * 2. 个人背靠背表现趋势（Player-Specific B2B Trend）
 * 3. 分距赔率（让分深浅/大分差局）与球队预计胜负趋势（Spread & Win/Loss Game Script Trend）
 */
export function buildAdvancedContextForSlate({ dateKey, players = [], injuries = null, siteInjuries = false, scoredGames = [], injuryPlayProfiles = null }) {
  const byPlayerId = new Map();
  const store = loadScoreboxStoreCached();
  if (!store?.games || !store?.fnbaToBao5) return byPlayerId;

  const fnbaToBao5 = store.fnbaToBao5;
  const profiles = store.fnbaProfiles ?? {};
  const rosterById = new Map((players ?? []).map(p => [String(p.id), p]));

  // 今日各队让分盘口（负数 = 本队让分/热门，正数 = 本队受让/冷门）
  const teamSpreadToday = new Map();
  for (const g of scoredGames ?? []) {
    const spreadFromHome = g?.spreadFromHome != null && Number.isFinite(Number(g.spreadFromHome))
      ? Number(g.spreadFromHome)
      : null;
    if (spreadFromHome != null) {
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
    const inj = siteInjuries ? injuryForPlayer(injuries, pid) : null;
    const assess = siteInjuries ? assessPlayerInjury(inj, pid, injuryPlayProfiles) : { chance: 0.97, absenceShare: 0.03 };
    if (!teamAlphas.has(latestTeam)) teamAlphas.set(latestTeam, []);
    teamAlphas.get(latestTeam).push({
      id: pid,
      name,
      avg,
      games: teamRecs.length,
      avail: assess.chance,
      absenceShare: assess.absenceShare,
      injuryLabel: inj?.label ?? null,
    });
  }
  for (const list of teamAlphas.values()) {
    list.sort((a, b) => b.avg - a.avg);
  }

  // 今日各队预计健康可打的主力集合（出战率 >= 65% 即视为预计在场主力，包含惯性挂Q铁人）
  const healthyStartersByTeam = new Map();
  for (const [pid, recs] of playerRecords) {
    const team = String(rosterById.get(pid)?.team ?? recs.at(-1)?.team ?? '').toUpperCase();
    if (!team) continue;
    const inj = siteInjuries ? injuryForPlayer(injuries, pid) : null;
    const assess = siteInjuries ? assessPlayerInjury(inj, pid, injuryPlayProfiles) : { chance: 0.97 };
    if (assess.chance < 0.65) continue;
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

    // 检查队内核心今日的缺阵比例与在场比例（支持多核同时缺阵，且不再因二核缺阵而短路大核复出回调）
    const missingAlphas = alphas.filter(a => a.absenceShare >= 0.15);
    const activeAlphas = alphas.filter(a => a.avail >= 0.65);
    const lineupNotes = [];

    if (missingAlphas.length) {
      // 场景 1：今日存在缺阵或出战成疑的核心（按推断后的真实缺阵比例 absenceShare 折算涨幅）
      let combinedApplied = false;
      if (missingAlphas.length >= 2) {
        const allPresent = recs.filter(r => missingAlphas.every(a => r.activeSet.has(a.id))).map(r => r.bao5);
        const allAbsent = recs.filter(r => missingAlphas.every(a => !r.activeSet.has(a.id))).map(r => r.bao5);
        if (allAbsent.length >= 1 && allPresent.length >= 3) {
          const avgWith = allPresent.reduce((s, v) => s + v, 0) / allPresent.length;
          const avgWithout = allAbsent.reduce((s, v) => s + v, 0) / allAbsent.length;
          if (avgWithout > avgWith * 1.08 && avgWith > 12) {
            const shrink = allAbsent.length / (allAbsent.length + 2.2);
            const meanAbsence = missingAlphas.reduce((s, a) => s + a.absenceShare, 0) / missingAlphas.length;
            lineupTakeoverBoost = clamp((avgWithout / avgWith - 1) * shrink * meanAbsence, 0, 0.22);
            combinedApplied = lineupTakeoverBoost > 0;
            if (combinedApplied) {
              lineupNotes.push(`多核缺阵爆发趋势：${missingAlphas.map(a => `${a.name}(缺阵率${Math.round(a.absenceShare * 100)}%)`).join('、')}，此前同缺 ${allAbsent.length} 场均分 ${round(avgWithout)} vs 齐整 ${round(avgWith)}，折算趋势 +${Math.round(lineupTakeoverBoost * 100)}%`);
            }
          }
        }
      }

      if (!combinedApplied) {
        let totalBoost = 0;
        const boostParts = [];
        for (const outAlpha of missingAlphas) {
          const withA = recs.filter(r => r.activeSet.has(outAlpha.id)).map(r => r.bao5);
          const withoutA = recs.filter(r => !r.activeSet.has(outAlpha.id)).map(r => r.bao5);
          if (withoutA.length >= 1 && withA.length >= 3) {
            const avgWith = withA.reduce((s, v) => s + v, 0) / withA.length;
            const avgWithout = withoutA.reduce((s, v) => s + v, 0) / withoutA.length;
            if (avgWithout > avgWith * 1.08 && avgWith > 12) {
              const shrink = withoutA.length / (withoutA.length + 2.2);
              const scaled = clamp((avgWithout / avgWith - 1) * shrink * outAlpha.absenceShare, 0, 0.22);
              if (scaled >= 0.008) {
                totalBoost += scaled;
                boostParts.push(`${outAlpha.name}(缺阵率${Math.round(outAlpha.absenceShare * 100)}%，无其 ${withoutA.length} 场均 ${round(avgWithout)} vs 同场 ${round(avgWith)})`);
              }
            }
          } else if (withoutA.length === 0 && outAlpha.avg >= 46 && starterRate >= 0.7 && overallAvg >= 26) {
            const priorBoost = 0.05 * outAlpha.absenceShare;
            if (priorBoost >= 0.015) {
              totalBoost += priorBoost;
              boostParts.push(`${outAlpha.name}(场均 ${round(outAlpha.avg)}，缺阵率${Math.round(outAlpha.absenceShare * 100)}%先验接管)`);
            }
          }
        }
        lineupTakeoverBoost = clamp(totalBoost, 0, 0.22);
        if (boostParts.length) {
          lineupNotes.push(`核心缺阵/存疑球权趋势：${boostParts.join('；')}，折算接管趋势 +${Math.round(lineupTakeoverBoost * 100)}%`);
        }
      }

      // 仅当至少一位核心大概率真正缺阵（缺阵率 >= 65%，即 Out / Doubtful / 高缺阵率真伤 Q）时才豁免队友背靠背折损
      const hasLikelyOutAlpha = missingAlphas.some(a => a.absenceShare >= 0.65);
      alphaOutTakeover = hasLikelyOutAlpha && lineupTakeoverBoost >= 0.04;
    }

    if (activeAlphas.length) {
      // 场景 2：今日预计在场的核心（含惯性挂Q铁人）—— 即使另一位二当家缺阵，也照常挤掉近 6 场因该在场核心此前缺阵产生的虚高水分
      let bestDilution = null;
      for (const alpha of activeAlphas) {
        const candidate = evaluateStarReturnDilution({
          records: recs,
          recent6,
          recent6Avg,
          isStarPresent: r => r.activeSet.has(alpha.id),
          starId: alpha.id,
          starName: alpha.name,
        });
        if (!candidate) continue;
        const scaledFactor = Number((1 - (1 - candidate.factor) * clamp(alpha.avail, 0, 1)).toFixed(3));
        const weighted = { ...candidate, factor: scaledFactor, avail: alpha.avail, inflation: candidate.inflation * alpha.avail };
        if (!bestDilution || weighted.inflation > bestDilution.inflation) {
          bestDilution = weighted;
        }
      }
      if (bestDilution && bestDilution.factor < 0.995) {
        recentDilutionFactor = bestDilution.factor;
        lineupNotes.push(`首发组合球权回归校验：此前无 ${bestDilution.starName} 的 ${bestDilution.withoutCount} 场小样本均分达 ${bestDilution.avgWithout}（同场均分 ${bestDilution.avgWith}），今日 ${bestDilution.starName} 预计在列（${Math.round(bestDilution.avail * 100)}%），近 6 场信号回调 ${Math.round((recentDilutionFactor - 1) * 100)}%`);
      } else if (!missingAlphas.length && topCombo && topCombo.count <= 2 && primaryAlpha && !topCombo.ids.includes(primaryAlpha.id) && topCombo.avg > overallAvg * 1.18) {
        lineupNotes.push(`首发组合观察：最高分首发组合（${topCombo.count} 场均 ${round(topCombo.avg)} 分）发生在无 ${primaryAlpha.name} 期间，今日核心在列，按常规同场基准评估`);
      }
    }

    if (lineupNotes.length) {
      lineupNote = lineupNotes.join('；');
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
