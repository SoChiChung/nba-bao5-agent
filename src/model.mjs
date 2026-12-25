import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentNBASeasonLabel, isPreseasonGame } from './preseason-stats.mjs';
import { matchupSignal } from '../data/history-player/matchup.mjs';
import { buildAdvancedContextForSlate, loadScoreboxStoreCached } from './advanced-context.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Vercel bundles the project under /var/task, which is read-only at runtime.
// Keep mutable runtime state in /tmp there; local runs continue using the repo.
export const RUNTIME_ROOT = process.env.VERCEL ? path.join('/tmp', 'nba-agent') : ROOT;
const readJson = p => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const round = x => Math.round((x + Number.EPSILON) * 10) / 10;

export function calcBao5Score(stats) {
  return Number(stats?.points ?? 0)
    + 1.2 * Number(stats?.rebounds ?? 0)
    + 1.5 * Number(stats?.assists ?? 0)
    + 3 * Number(stats?.steals ?? 0)
    + 3 * Number(stats?.blocks ?? 0)
    - Number(stats?.turnovers ?? 0);
}
const DEFENSE_TEAM_ALIAS = { GS:'GSW', NO:'NOP', NY:'NYK', PHO:'PHX', SA:'SAS' };
const normalizeDefenseTeam = team => {
  const key = String(team ?? '').toUpperCase();
  return DEFENSE_TEAM_ALIAS[key] ?? key;
};
function loadPlayerPositionIndex(){
  const playerPositionIndex=new Map();
  try{
    const data=readJson('data/player-position/positions.json');
    const currentSeason=currentNBASeasonLabel();
    if(data?._meta?.seasonLabel&&data._meta.seasonLabel!==currentSeason)return playerPositionIndex;
    for(const item of data?.players??[]){
      if(item?.onRoster!==true||item?.bao5Id==null)continue;
      playerPositionIndex.set(String(item.bao5Id),item);
    }
  }catch{}
  return playerPositionIndex;
}

function buildDefenseRankIndex(defenseRows) {
  const byPos = new Map();
  for (const pos of ['PG', 'SG', 'SF', 'PF', 'C']) {
    const rows = (defenseRows ?? []).filter(row => String(row.Position ?? '').toUpperCase() === pos
      && row.PTS != null && String(row.PTS).trim() !== ''
      && Number.isFinite(Number(row.PTS)) && normalizeDefenseTeam(row.Team));
    if (rows.length < 2) continue;
    const teamMap = new Map();
    const ptsList = rows.map(row => Number(row.PTS));
    for (let i = 0; i < rows.length; i++) {
      const teamKey = normalizeDefenseTeam(rows[i].Team);
      if (teamMap.has(teamKey)) continue;
      const targetPts = ptsList[i];
      let lower = 0, tied = 0;
      for (const pts of ptsList) {
        if (pts < targetPts) lower++;
        else if (pts === targetPts) tied++;
      }
      const rank = lower + (tied + 1) / 2;
      teamMap.set(teamKey, { position: pos, rank, teams: rows.length, signal: (rank - (rows.length + 1) / 2) / ((rows.length - 1) / 2) });
    }
    byPos.set(pos, teamMap);
  }
  return byPos;
}

/**
 * Compare the opponent with teams defending each player's estimated position,
 * weighting each defense signal by the player's on-court position share. PTS_Rank spans all 150
 * team-position rows, so its global midpoint makes average defenses look
 * systematically different by position. Re-rank PTS within each position;
 * 1 is toughest, 30 allows the most points.
 */
function positionMatchup(defenseRows, opponent, player, positionEstimate=null, defenseIndex=null) {
  const raw = String(player?.positionRaw ?? '').toUpperCase();
  const directPosition = ['PG', 'SG', 'SF', 'PF', 'C'].includes(raw) ? [raw] : null;
  const rawParts = raw.split(/[^A-Z]+/).filter(Boolean);
  const hasGuard = rawParts.includes('G');
  const hasForward = rawParts.includes('F');
  const hasCenter = rawParts.includes('C');
  const fallbackPositions = directPosition
    ?? (hasCenter && hasForward ? ['PF', 'C']
      : hasGuard && hasForward ? (player?.position === 'back' ? ['PG', 'SG'] : ['SF', 'PF'])
        : hasGuard ? ['PG', 'SG']
          : hasForward ? ['SF', 'PF']
            : hasCenter ? ['C']
              : player?.position === 'back' ? ['PG', 'SG'] : ['SF', 'PF', 'C']);
  const distribution=positionEstimate?.distribution;
  let estimateWeights=positionEstimate?.onRoster===true&&distribution&&typeof distribution==='object'
    ?Object.entries(distribution).filter(([position,value])=>['PG','SG','SF','PF','C'].includes(position)&&Number(value)>0&&Number.isFinite(Number(value))).map(([position,value])=>[position,Number(value)])
    :[];
  if(!estimateWeights.length&&positionEstimate?.onRoster===true&&['PG','SG','SF','PF','C'].includes(positionEstimate?.primary))estimateWeights=[[positionEstimate.primary,100]];
  const positionSource=estimateWeights.length?'position-estimate-distribution':'bao5-position-fallback';
  const sourceWeights=estimateWeights.length?estimateWeights:fallbackPositions.map(position=>[position,1]);
  const sourceWeightTotal=sourceWeights.reduce((sum,[,weight])=>sum+weight,0);
  const normalizedSourceWeights=Object.fromEntries(sourceWeights.map(([position,weight])=>[position,weight/sourceWeightTotal]));
  const opponentKey = normalizeDefenseTeam(opponent);
  const index = defenseIndex ?? buildDefenseRankIndex(defenseRows);
  const ranks = sourceWeights.map(([position,weight]) => {
    const hit = index.get(position)?.get(opponentKey);
    if (!hit) return null;
    return { position, weight, rank: hit.rank, teams: hit.teams, signal: hit.signal };
  }).filter(Boolean);
  if (!ranks.length) return {
    positions:sourceWeights.map(([position])=>position),positionWeights:normalizedSourceWeights,
    primaryPosition:positionEstimate?.primary??null,positionBasis:positionEstimate?.basis??null,
    positionConfidence:Number.isFinite(Number(positionEstimate?.confidence))?Number(positionEstimate.confidence):null,
    positionSource,rank:null,signal:0,teams:0,
  };
  const matchedWeight=ranks.reduce((sum,item)=>sum+item.weight,0);
  const normalizedWeights=Object.fromEntries(ranks.map(item=>[item.position,item.weight/matchedWeight]));
  return {
    positions:ranks.sort((a,b)=>b.weight-a.weight).map(item=>item.position),
    positionWeights:normalizedWeights,
    primaryPosition:positionEstimate?.primary??ranks[0]?.position??null,
    positionBasis:positionEstimate?.basis??null,
    positionConfidence:Number.isFinite(Number(positionEstimate?.confidence))?Number(positionEstimate.confidence):null,
    positionSource,
    rank:ranks.reduce((sum,item)=>sum+item.rank*item.weight,0)/matchedWeight,
    signal:ranks.reduce((sum,item)=>sum+item.signal*item.weight,0)/matchedWeight,
    teams: Math.min(...ranks.map(item => item.teams)),
  };
}

function siteInjuryReportUsable(injuries,dateKey){
  const reportDate=injuries?.serverDate??injuries?.date;
  const reportDay=Date.parse(`${reportDate}T00:00:00Z`);
  const slateDay=Date.parse(`${dateKey}T00:00:00Z`);
  const ageDays=(slateDay-reportDay)/86_400_000;
  const hasReport=Object.keys(injuries?.statuses??{}).length>0||(injuries?.restricted??[]).length>0;
  return hasReport&&Number.isFinite(ageDays)&&ageDays>=0;
}

export function injuryForPlayer(injuries, playerId) {
  const id = String(playerId);
  return injuries?.statuses?.[id] ?? injuries?.restricted?.find(item => String(item?.id) === id) ?? null;
}

export function collectInjuryStatuses(injuries) {
  const statuses = new Map(Object.entries(injuries?.statuses ?? {}).map(([id, status]) => [String(id), status]));
  for (const status of injuries?.restricted ?? []) {
    if (status?.id != null && !statuses.has(String(status.id))) statuses.set(String(status.id), status);
  }
  return statuses;
}

export function injuryHardExclude(item) {
  if (!item) return false;
  const key = String(item.key ?? '').toLowerCase();
  const label = String(item.label ?? '');
  return Boolean(item.hardExclude)
    || ['out', 'questionable', 'doubtful'].includes(key)
    || /缺阵|出战成疑|存疑|大概率缺阵/.test(label);
}

export function easternDayStartMs(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).map(p => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offsetMs = asUtc - Math.floor(date.getTime() / 1000) * 1000;
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, 0, 0, 0) - offsetMs;
}

export function filterTodayInjuryChanges(changeFeed, now = new Date()) {
  const cutoffMs = easternDayStartMs(now);
  return (changeFeed?.changes ?? [])
    .filter(change => Number(change?.detectedAt) >= cutoffMs)
    .sort((a, b) => Number(a.detectedAt ?? 0) - Number(b.detectedAt ?? 0));
}

export function mergeTodayInjuryChanges(report, changeFeed, now = new Date()) {
  if (!report || typeof report !== 'object') return report;
  const currentChanges = filterTodayInjuryChanges(changeFeed, now);
  for (const change of currentChanges) {
    const id = String(change.playerId ?? '');
    if (!id) continue;
    const status = change.to ?? {};
    const old = report.statuses?.[id] ?? {};
    const merged = {
      ...old,
      key: status.key ?? old.key,
      label: status.label ?? old.label,
      probability: status.probability ?? old.probability,
      detail: change.detail ?? old.detail,
      source: 'injury-changes',
    };
    report.statuses ??= {};
    report.statuses[id] = merged;
    report.restricted = (report.restricted ?? []).filter(item => String(item.id) !== id);
    if (!['available', 'probable'].includes(merged.key)) report.restricted.push({ id, ...merged });
  }
  return report;
}

/**
 * 将 NBA 官方已确认的首发名单合并进伤病报告：
 * 一旦球员进入官方首发五人，即视为 100% 必定出战，清除滞后的 Questionable/Doubtful/Probable 伤病标签与禁选标记。
 */
export function mergeConfirmedStarters(report, starterEntries = []) {
  if (!report || typeof report !== 'object') return { upgraded: [], total: 0 };
  report.statuses ??= {};
  report.restricted ??= [];
  const upgraded = [];
  let total = 0;
  for (const entry of starterEntries) {
    const id = String(typeof entry === 'object' ? (entry.id ?? entry.personId ?? '') : entry);
    if (!id) continue;
    total++;
    const gameLabel = typeof entry === 'object' ? (entry.gameLabel ?? '') : '';
    const old = report.statuses[id] ?? {};
    const oldKey = String(old.key ?? '').toLowerCase();
    const hadInjuryFlag = Boolean(oldKey && oldKey !== 'available') || injuryHardExclude(old);
    if (hadInjuryFlag) {
      upgraded.push({ id, name: old.n ?? entry?.name ?? id, fromKey: oldKey || 'restricted', fromLabel: old.label ?? oldKey });
    }
    report.statuses[id] = {
      ...old,
      key: 'available',
      label: '已确认首发',
      probability: '100%',
      hardExclude: false,
      starterConfirmed: true,
      detail: gameLabel ? `NBA官方首发已确认（${gameLabel}），必定出战` : 'NBA官方首发已确认，必定出战',
      source: 'nba-official-starters',
    };
    report.restricted = report.restricted.filter(item => String(item.id) !== id);
  }
  return { upgraded, total };
}

const TEAM_CN = { ATL:'老鹰',BOS:'凯尔特人',BKN:'篮网',CHA:'黄蜂',CHI:'公牛',CLE:'骑士',DAL:'独行侠',DEN:'掘金',DET:'活塞',GSW:'勇士',HOU:'火箭',IND:'步行者',LAC:'快船',LAL:'湖人',MEM:'灰熊',MIA:'热火',MIL:'雄鹿',MIN:'森林狼',NOP:'鹈鹕',NYK:'尼克斯',OKC:'雷霆',ORL:'魔术',PHI:'76人',PHX:'太阳',POR:'开拓者',SAC:'国王',SAS:'马刺',TOR:'猛龙',UTA:'爵士',WAS:'奇才' };

export const MODEL_MODES = {
  lowRisk: { label:'稳健优先', recent:0.18, history:0.08, matchup:0.04, odds:0.04, injury:1.25, replacement:0.14, crowd:0.08 },
  highRisk: { label:'近期冲刺', recent:0.42, history:0.24, matchup:0.06, odds:0.08, injury:1, replacement:0.28, crowd:0.12 },
  // 方案 C：温和化前五趋势模式的近期与热度权重，避免过度追逐 6 场小样本热手与赢家偏差
  crowdFocus: { label:'前五趋势', recent:0.30, history:0.12, matchup:0.04, odds:0.04, injury:1.1, replacement:0.18, crowd:0.18 },
  matchupFocus: { label:'对位优先', recent:0.2, history:0.1, matchup:0.1, odds:0.08, injury:1.15, replacement:0.18, crowd:0.12 },
  balanced: { label:'均衡探索', recent:0.28, history:0.16, matchup:0.06, odds:0.08, injury:1.1, replacement:0.2, crowd:0.18 },
};

function sameLineupIds(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== 5 || right.length !== 5) return false;
  const a = left.map(String).sort(), b = right.map(String).sort();
  return a.every((id, index) => id === b[index]);
}

const PLAYER_LOG_TEAM_ALIAS = { GS:'GSW', NO:'NOP', NY:'NYK', PHO:'PHX', SA:'SAS' };
const normalizePlayerLogTeam = value => {
  const key=String(value??'').trim().toUpperCase();
  return PLAYER_LOG_TEAM_ALIAS[key]??key;
};

/** Attach per-player realized scores to settled forecast snapshots using ID, opponent, and date. */
export function attachPlayerActualsFromLogs(history = [], logStore = {}, settledDates = [], schedule = []) {
  const settled=new Set([...settledDates].map(String));
  const dayMs=86_400_000;
  const counts={rows:0,playerResults:0,dnpResults:0,completeModelLineups:0};
  const completedGamesById=new Map((schedule??[]).filter(game=>Number(game?.status)===3&&game?.id!=null).map(game=>[String(game.id),game]));
  const completedTeamGames=new Set();
  for(const player of Object.values(logStore?.players??{})){
    const team=normalizePlayerLogTeam(player?.team);
    if(!team)continue;
    for(const log of player.logs??[]){
      const date=String(log?.date??'').slice(0,10);
      const opponent=normalizePlayerLogTeam(log?.oppAbbr);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!opponent)continue;
      completedTeamGames.add(`${date}|${[team,opponent].sort().join('|')}`);
    }
  }
  for(const row of history){
    if(!settled.has(String(row?.dateKey??''))||!Array.isArray(row?.playerForecasts))continue;
    const forecastById=new Map();
    const dateMs=Date.parse(`${row.dateKey}T00:00:00Z`);
    if(!Number.isFinite(dateMs))continue;
    for(const forecast of row.playerForecasts){
      const id=String(forecast?.id??'');
      const predicted=Number(forecast?.predicted);
      if(!id||!forecast?.lossEligible||!forecast?.hasGame||!Number.isFinite(predicted)||predicted<=0)continue;
      const opponent=normalizePlayerLogTeam(forecast.opponent);
      if(!opponent)continue;
      const team=normalizePlayerLogTeam(forecast.team);
      const scheduledGame=completedGamesById.get(String(forecast.gameId??''));
      const scheduledTeams=scheduledGame?[normalizePlayerLogTeam(scheduledGame.home),normalizePlayerLogTeam(scheduledGame.away)]:[];
      const scheduledDate=scheduledGame&&team&&scheduledTeams.includes(team)&&scheduledTeams.includes(opponent)
        ?(scheduledGame.utc&&Number.isFinite(Date.parse(scheduledGame.utc))
          ?new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date(scheduledGame.utc))
          :String(scheduledGame.date??'').slice(0,10)):'';
      const logs=logStore?.players?.[id]?.logs??[];
      const possibleMatches=logs.filter(log=>{
        const logDate=String(log?.date??'').slice(0,10);
        const logMs=Date.parse(`${logDate}T00:00:00Z`);
        return normalizePlayerLogTeam(log?.oppAbbr)===opponent&&Number.isFinite(logMs)&&Math.abs(logMs-dateMs)<=dayMs;
      });
      const matches=scheduledDate?possibleMatches.filter(log=>String(log?.date??'').slice(0,10)===scheduledDate):possibleMatches;
      let actual,stats,actualGameDate,actualOpponent,actualSource;
      if(matches.length===1){
        const log=matches[0];
        const statKeys=['points','rebounds','assists','steals','blocks','turnovers'];
        stats=Object.fromEntries(statKeys.map(key=>[key,Number(log[key])]));
        if(statKeys.some(key=>log[key]==null||!Number.isFinite(stats[key])))continue;
        actual=Number.isFinite(Number(log.bao5))?Number(log.bao5):calcBao5Score(stats);
        actualGameDate=String(log.date).slice(0,10);
        actualOpponent=normalizePlayerLogTeam(log.oppAbbr);
        actualSource='current-season-player-log';
      }else if(matches.length===0){
        if(!team)continue;
        const candidateDates=[-1,0,1].map(offset=>new Date(dateMs+offset*dayMs).toISOString().slice(0,10));
        const gameDates=scheduledDate?[scheduledDate]:candidateDates.filter(date=>completedTeamGames.has(`${date}|${[team,opponent].sort().join('|')}`));
        if(gameDates.length!==1)continue;
        actual=0;
        stats={points:0,rebounds:0,assists:0,steals:0,blocks:0,turnovers:0};
        actualGameDate=gameDates[0];
        actualOpponent=opponent;
        actualSource='completed-team-game-no-player-boxscore';
        counts.dnpResults++;
      }else continue;
      forecast.actual=Number(actual.toFixed(1));
      forecast.actualStats={...stats,minutes:actualSource==='completed-team-game-no-player-boxscore'?0:Number.isFinite(Number(matches[0]?.minutes))?Number(matches[0].minutes):null};
      forecast.actualGameDate=actualGameDate;
      forecast.actualOpponent=actualOpponent;
      forecast.actualSource=actualSource;
      forecast.scoreError=Number((actual-predicted).toFixed(1));
      forecastById.set(id,forecast);
      counts.playerResults++;
    }
    if(forecastById.size)counts.rows++;
    const modelIds=(row.players??[]).map(String);
    if(modelIds.length!==5||!modelIds.every(id=>Number.isFinite(Number(forecastById.get(id)?.actual))))continue;
    const total=modelIds.reduce((sum,id)=>sum+Number(forecastById.get(id).actual),0);
    row.modelActualTotal=Number(total.toFixed(1));
    row.modelScoreDelta=Number((row.modelActualTotal-Number(row.expected??0)).toFixed(1));
    row.modelActualSource='current-season-player-logs';
    row.modelActualUpdatedAt=new Date().toISOString();
    row.settled=true;
    counts.completeModelLineups++;
  }
  return counts;
}

/** Return an outcome only when it belongs to the five players being scored. */
function modelForecastActual(row) {
  if (row?.modelActualTotal != null && Number.isFinite(Number(row.modelActualTotal))) return Number(row.modelActualTotal);
  if (row?.resultSource === 'bao5-rankings-api') {
    const submitted = row.bao5Players ?? row.submission?.playerIds;
    return sameLineupIds(row.players, submitted) && Number.isFinite(Number(row.actualTotal)) ? Number(row.actualTotal) : null;
  }
  if (['manual-result', 'nba-official-boxscore'].includes(row?.resultSource)) {
    return row.actualTotal != null && Number.isFinite(Number(row.actualTotal)) ? Number(row.actualTotal) : null;
  }
  return row?.resultSource == null && row?.actualTotal != null && Number.isFinite(Number(row.actualTotal))
    ? Number(row.actualTotal) : null;
}

// 为历史预测补上赛季阶段和结算状态。BAO5 的结算分只有在账号阵容与模型阵容一致时，
// 才能作为这条预测的实际值；不同阵容由模型球员逐场结果另行计算。
export function prepareHistoryForCalibration(history = [], schedule = [], readSnapshot = () => null) {
  const gamesByDate = new Map();
  for (const game of schedule ?? []) {
    if (!game?.date) continue;
    if (!gamesByDate.has(game.date)) gamesByDate.set(game.date, []);
    gamesByDate.get(game.date).push(game);
  }
  return history.map(row => {
    const games = gamesByDate.get(row.dateKey) ?? [];
    const inferredPhase = games.length ? (games.some(isPreseasonGame) ? 'preseason' : 'regular') : null;
    let snapshot = null;
    try { snapshot = readSnapshot?.(row.dateKey) ?? null; } catch { /* missing snapshot */ }
    const dailySettled = snapshot?.mine?.day?.settled;
    const officialBoxscoreSettled = row.resultSource === 'nba-official-boxscore' && games.length > 0 && games.every(game => Number(game.status) === 3);
    const settled = row.resultSource === 'manual-result' ? row.settled === true
      : officialBoxscoreSettled || (typeof dailySettled === 'boolean' ? dailySettled : row.settled === true);
    return { ...row, phase: inferredPhase ?? row.phase ?? null, settled, modelCalibrationActualTotal: modelForecastActual(row) };
  });
}

// 每个赛季阶段单独校准，防止季前赛低分把常规赛预测压低。
// 只纳入明确结算的样本；小样本向 1.0 收缩，最终系数限制在 ±15%。
export function deriveCalibration(history = []) {
  const complete = history
    .filter(row => row.settled === true && ['preseason', 'regular'].includes(row.phase)
      && row.modelCalibrationActualTotal != null && Number.isFinite(Number(row.modelCalibrationActualTotal))
      && row.expected != null && Number.isFinite(Number(row.expected)) && Number(row.expected) > 0)
    .sort((a, b) => String(a.dateKey ?? '').localeCompare(String(b.dateKey ?? '')));
  const summarize = phase => {
    const samples = complete.filter(row => row.phase === phase);
    const ratioFor = rows => {
      const predicted = rows.reduce((sum, row) => sum + Number(row.expected), 0);
      const actual = rows.reduce((sum, row) => sum + Number(row.modelCalibrationActualTotal), 0);
      return predicted > 0 ? actual / predicted : null;
    };
    const lossFor = rows => {
      if (!rows.length) return { mae:null, rmse:null, mape:null, bias:null };
      const deltas=rows.map(row=>Number(row.modelCalibrationActualTotal)-Number(row.expected));
      return {
        mae:Number((deltas.reduce((sum,value)=>sum+Math.abs(value),0)/rows.length).toFixed(1)),
        rmse:Number(Math.sqrt(deltas.reduce((sum,value)=>sum+value*value,0)/rows.length).toFixed(1)),
        mape:Number((rows.reduce((sum,row)=>sum+Math.abs(Number(row.modelCalibrationActualTotal)-Number(row.expected))/Number(row.expected),0)/rows.length*100).toFixed(1)),
        bias:Number((deltas.reduce((sum,value)=>sum+value,0)/rows.length).toFixed(1)),
      };
    };
    const allTimeRatio = ratioFor(samples);
    const recent = samples.slice(-7);
    const recentRatio = ratioFor(recent);
    const recentWeight = Math.min(0.5, recent.length / 14);
    const blended = allTimeRatio == null ? 1 : recentRatio == null ? allTimeRatio : allTimeRatio * (1 - recentWeight) + recentRatio * recentWeight;
    const sampleWeight = Math.min(1, samples.length / 5);
    const factor = samples.length ? clamp(1 + (clamp(blended, 0.85, 1.15) - 1) * sampleWeight, 0.85, 1.15) : 1;
    return {
      factor: Number(factor.toFixed(3)), count: samples.length, allTimeRatio, recentCount: recent.length,
      recentRatio, recentWeight, allTimeLoss:lossFor(samples), recentLoss:lossFor(recent),
    };
  };
  return { preseason: summarize('preseason'), regular: summarize('regular') };
}

// 方案 C：自动模式以「实际阵容得分与稳定性综合表现」为主目标（而非仅按 MAPE 最小），
// 避免因预测误差口径而长期锁定实际得分偏低的高噪声模式。
export function selectAutoMode(history = []) {
  const keys=Object.keys(MODEL_MODES);
  const samples=history.map(row=>({...row,modelCalibrationActualTotal:row.modelCalibrationActualTotal??modelForecastActual(row)}))
    .filter(row=>row.phase==='regular'&&row.settled===true&&row.selectedMode&&keys.includes(row.selectedMode)
    &&Number.isFinite(Number(row.expected))&&Number(row.expected)>0
    &&Number.isFinite(Number(row.modelCalibrationActualTotal))&&Number(row.modelCalibrationActualTotal)>=0);
  const total=samples.length;
  const rowsByMode=Object.fromEntries(keys.map(key=>[key,samples.filter(row=>row.selectedMode===key).slice(-20)]));
  const leastSamples=Math.min(...keys.map(key=>rowsByMode[key].length));
  if(leastSamples<2){const underused=keys.filter(key=>rowsByMode[key].length===leastSamples);return underused[total%underused.length];}
  const stats=keys.map(key=>{
    const rows=rowsByMode[key];
    const actuals=rows.map(row=>Number(row.modelCalibrationActualTotal));
    const meanActual=actuals.reduce((sum,v)=>sum+v,0)/rows.length;
    const variance=rows.length>1?actuals.reduce((sum,v)=>sum+(v-meanActual)**2,0)/rows.length:0;
    const stdActual=Math.sqrt(variance);
    const meanAbsolutePercentageError=rows.reduce((sum,row)=>sum+Math.abs(Number(row.modelCalibrationActualTotal)-Number(row.expected))/Number(row.expected),0)/rows.length;
    // 综合分：实际均分 - 0.15×波动标准差，兼顾得分高度与稳定性
    const utility=meanActual-0.15*stdActual;
    return {key,count:rows.length,meanActual,stdActual,utility,loss:meanAbsolutePercentageError};
  });
  return stats.sort((a,b)=>b.utility-a.utility||a.loss-b.loss||b.count-a.count)[0]?.key??'balanced';
}

let cachedSeasonLogs = { mtimeMs: 0, players: {} };
function loadCurrentSeasonLogsCached() {
  const file = path.join(ROOT, 'data', 'history-player', 'current-season-logs.json');
  try {
    const stat = fs.statSync(file);
    if (cachedSeasonLogs.mtimeMs === stat.mtimeMs) return cachedSeasonLogs.players;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    cachedSeasonLogs = { mtimeMs: stat.mtimeMs, players: parsed?.players ?? {} };
    return cachedSeasonLogs.players;
  } catch {
    return {};
  }
}

let cachedInjurySnapshots = { sig: '', byEtDate: new Map() };
function loadInjurySnapshotsCached() {
  const dir = path.join(ROOT, 'data', 'bao5', 'injury', 'snapshots');
  try {
    const files = fs.readdirSync(dir).filter(f => /^injuries_\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    if (!files.length) return cachedInjurySnapshots.byEtDate;
    const lastStat = fs.statSync(path.join(dir, files.at(-1)));
    const sig = `${files.length}:${files.at(-1)}:${lastStat.mtimeMs}`;
    if (cachedInjurySnapshots.sig === sig) return cachedInjurySnapshots.byEtDate;
    const byEtDate = new Map();
    for (const file of files) {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        const etDate = doc?.date ?? file.slice(9, 19);
        if (!etDate || etDate < '2026-10-20') continue;
        const compact = {};
        for (const [id, st] of Object.entries(doc?.statuses ?? {})) {
          if (st?.carry === true) continue;
          const key = String(st?.key ?? '').toLowerCase();
          if (['questionable', 'probable', 'doubtful', 'out'].includes(key)) {
            compact[String(id)] = key;
          }
        }
        byEtDate.set(etDate, compact);
      } catch { /* skip malformed snapshot */ }
    }
    cachedInjurySnapshots = { sig, byEtDate };
    return byEtDate;
  } catch {
    return new Map();
  }
}

const shiftIsoDays = (dateKey, days) => new Date(Date.parse(`${dateKey}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * 构建每位球员截至 cutoffDate（严格 < cutoffDate，杜绝未来泄露）的「带伤标签历史出战画像」：
 * 专门识别字母哥这类经常在赛前挂 Questionable / GTD、但临场高频升级出战的「惯性挂Q铁人」，
 * 与真正长期休战或挂Q必休的球员区分开。
 */
export function buildInjuryPlayProfileIndex({ dateKey = null, players = [], schedule = [] } = {}) {
  const profiles = new Map();
  const cutoff = dateKey || '9999-12-31';
  const snapsByEt = loadInjurySnapshotsCached();
  const scorebox = loadScoreboxStoreCached();
  const logPlayers = loadCurrentSeasonLogsCached();

  const teamDatesMap = new Map();
  const addTeamGameDate = (team, bjtDate) => {
    if (!team || !bjtDate || bjtDate < '2026-10-21' || bjtDate >= cutoff) return;
    if (!teamDatesMap.has(team)) teamDatesMap.set(team, new Set());
    teamDatesMap.get(team).add(bjtDate);
  };

  for (const g of schedule ?? []) {
    if (Number(g?.status) === 3 && !isPreseasonGame(g) && g?.date) {
      addTeamGameDate(String(g.home ?? '').toUpperCase(), g.date);
      addTeamGameDate(String(g.away ?? '').toUpperCase(), g.date);
    }
  }

  const playedBjtByPlayer = new Map();
  const addPlayerPlayedDate = (pid, bjtDate) => {
    if (!pid || !bjtDate || bjtDate < '2026-10-21' || bjtDate >= cutoff) return;
    if (!playedBjtByPlayer.has(pid)) playedBjtByPlayer.set(pid, new Set());
    playedBjtByPlayer.get(pid).add(bjtDate);
  };

  if (scorebox?.games && scorebox?.fnbaToBao5) {
    const fnbaToBao5 = scorebox.fnbaToBao5;
    for (const g of Object.values(scorebox.games)) {
      if (!g?.date || g.date < '2026-10-21' || g.date >= cutoff) continue;
      addTeamGameDate(String(g.home ?? '').toUpperCase(), g.date);
      addTeamGameDate(String(g.away ?? '').toUpperCase(), g.date);
      for (const entry of g.players ?? []) {
        if (Number(entry?.minutes) <= 0) continue;
        const bid = fnbaToBao5[String(entry.fnbaId)];
        if (bid) addPlayerPlayedDate(String(bid), g.date);
      }
    }
  }

  const sortedTeamDates = new Map();
  for (const [team, set] of teamDatesMap) {
    sortedTeamDates.set(team, [...set].sort());
  }

  const rosterById = new Map((players ?? []).map(p => [String(p.id), p]));
  const allIds = new Set([...rosterById.keys(), ...Object.keys(logPlayers)]);
  for (const pid of allIds) {
    const rosterPlayer = rosterById.get(pid);
    const logEntry = logPlayers[pid];
    const team = String(rosterPlayer?.team ?? logEntry?.team ?? '').toUpperCase();
    if (!team) continue;

    // 用日更 current-season-logs.json 补齐周中新增场次（log.date 为美东日期 ET，对应北京赛程日 ET+1）
    const knownTeamSet = teamDatesMap.get(team);
    for (const l of logEntry?.logs ?? []) {
      if (Number(l?.minutes) <= 0 || !l?.date) continue;
      const etDate = String(l.date).slice(0, 10);
      if (etDate < '2026-10-20') continue;
      const bjtCandidate = shiftIsoDays(etDate, 1);
      const alignedBjt = knownTeamSet?.has(bjtCandidate) ? bjtCandidate : (knownTeamSet?.has(etDate) ? etDate : bjtCandidate);
      if (alignedBjt < cutoff) {
        addTeamGameDate(team, alignedBjt);
        addPlayerPlayedDate(pid, alignedBjt);
      }
    }
  }

  for (const [team, set] of teamDatesMap) {
    sortedTeamDates.set(team, [...set].sort());
  }

  for (const pid of allIds) {
    const rosterPlayer = rosterById.get(pid);
    const logEntry = logPlayers[pid];
    const team = String(rosterPlayer?.team ?? logEntry?.team ?? '').toUpperCase();
    const teamDates = sortedTeamDates.get(team);
    if (!team || !teamDates?.length) continue;

    const playedDates = playedBjtByPlayer.get(pid) ?? new Set();
    let playedGames = 0;
    let qGames = 0;
    let qPlayed = 0;
    let probGames = 0;
    let probPlayed = 0;

    for (const bjtDate of teamDates) {
      const played = playedDates.has(bjtDate);
      if (played) playedGames++;
      const et = shiftIsoDays(bjtDate, -1);
      const etPrev = shiftIsoDays(bjtDate, -2);
      const keyGameDay = snapsByEt.get(et)?.[pid] ?? null;
      const keyPrevDay = snapsByEt.get(etPrev)?.[pid] ?? null;
      // 赛前窗口 [etPrev, et] 曾挂 Questionable（且前一日并非已确认 Out 长期伤号）
      if (keyGameDay === 'questionable' || (keyPrevDay === 'questionable' && keyGameDay !== 'doubtful')) {
        qGames++;
        if (played) qPlayed++;
      } else if (keyGameDay === 'probable' || keyPrevDay === 'probable') {
        probGames++;
        if (played) probPlayed++;
      }
    }

    let missedStreak = 0;
    for (let i = teamDates.length - 1; i >= 0; i--) {
      if (playedDates.has(teamDates[i])) break;
      missedStreak++;
    }

    const teamGames = teamDates.length;
    profiles.set(pid, {
      team,
      teamGames,
      playedGames,
      attendanceRate: Number((playedGames / teamGames).toFixed(3)),
      missedStreak,
      qGames,
      qPlayed,
      probGames,
      probPlayed,
      gtdGames: qGames + probGames,
      gtdPlayed: qPlayed + probPlayed,
    });
  }
  return profiles;
}

/**
 * 综合当前伤病条目 + 球员历史挂标实绩，给出统一的出战概率、缺阵比例与选阵硬排除判定。
 */
export function assessPlayerInjury(injury, playerId, injuryPlayProfiles = null) {
  if (!injury) {
    return { chance: 0.97, absenceShare: 0.03, hardExclude: false, habitualQIronman: false, profileApplied: false, note: null };
  }
  if (injury.starterConfirmed === true) {
    return { chance: 1, absenceShare: 0, hardExclude: false, habitualQIronman: false, profileApplied: false, note: 'NBA官方首发已确认，必定出战' };
  }
  const id = String(playerId ?? '');
  const key = String(injury.key ?? '').toLowerCase();
  const profile = injuryPlayProfiles?.get(id) ?? null;

  if (key !== 'questionable') {
    let chance = probability(injury);
    if (key === 'probable' && profile && profile.teamGames >= 8 && profile.attendanceRate >= 0.85 && profile.missedStreak === 0) {
      chance = Math.max(chance, 0.88);
    }
    const hardExclude = injuryHardExclude(injury);
    return {
      chance: Number(chance.toFixed(3)),
      absenceShare: Number(clamp(1 - chance, 0, 1).toFixed(3)),
      hardExclude,
      habitualQIronman: false,
      profileApplied: false,
      note: null,
    };
  }

  // Questionable（出战成疑 / 每日观察）：结合历史挂Q实绩 + 本季出勤率 + 连休状态 + 多源文本推断真实出战率
  const priorWeight = 3.0;
  const priorMean = 0.55;
  const qGames = profile?.qGames ?? 0;
  const qPlayed = profile?.qPlayed ?? 0;
  const probGames = profile?.probGames ?? 0;
  const probPlayed = profile?.probPlayed ?? 0;
  let chance = (priorWeight * priorMean + qPlayed + 0.35 * probPlayed) / (priorWeight + qGames + 0.35 * probGames);

  if (profile && profile.teamGames >= 5) {
    if (profile.missedStreak === 0 && profile.attendanceRate >= 0.78) {
      chance += clamp((profile.attendanceRate - 0.72) * 0.55, 0, 0.13);
    } else if (profile.missedStreak >= 5) {
      chance -= 0.18;
    } else if (profile.missedStreak >= 2) {
      chance -= 0.12;
    } else if (profile.missedStreak === 1) {
      chance -= 0.04;
    }
    if (profile.teamGames >= 8 && profile.attendanceRate < 0.45) {
      chance -= 0.08;
    }
  }

  const combinedText = [
    injury.detail ?? '',
    ...(injury.others ?? []).map(o => `${o?.label ?? ''} ${o?.detail ?? ''}`),
  ].join(' ');
  const hasNegativeCue = /doubtful|unlikely|expected to miss|will not play|大概率缺阵|缺阵/i.test(combinedText);
  const hasPositiveCue = !hasNegativeCue && /probable|expected to play|will play|available to play|大概率出战|可以出战/i.test(combinedText);
  if (hasPositiveCue) chance += 0.09;
  if (hasNegativeCue) chance -= 0.14;

  chance = Number(clamp(chance, 0.20, 0.88).toFixed(3));
  const absenceShare = Number(clamp(1 - chance, 0, 1).toFixed(3));

  // 严格解锁条件：上一场正常出战（无连休）+ 本季出勤率 >=82% + 历史带伤挂标样本 >=3 且挂Q出战率 >=65% + 推断出战率 >=78%
  const habitualQIronman = Boolean(
    !hasNegativeCue
    && profile
    && profile.missedStreak === 0
    && profile.teamGames >= 8
    && profile.attendanceRate >= 0.82
    && profile.gtdGames >= 3
    && (qGames === 0 || qPlayed / qGames >= 0.65)
    && chance >= 0.78,
  );
  const hardExclude = !habitualQIronman;

  let note = null;
  if (profile && (qGames > 0 || profile.teamGames >= 6)) {
    const attPct = Math.round(profile.attendanceRate * 100);
    const qDesc = qGames > 0 ? `历史挂Q ${qPlayed}/${qGames} 出战` : `历史带伤 ${profile.gtdPlayed}/${profile.gtdGames} 出战`;
    const streakDesc = profile.missedStreak === 0 ? '上场正常出战' : `已连休 ${profile.missedStreak} 场`;
    if (habitualQIronman) {
      note = `惯性挂Q铁人修正（本季出勤 ${profile.playedGames}/${profile.teamGames} 即 ${attPct}%、${qDesc}、${streakDesc}）：推断真实出战率 ${Math.round(chance * 100)}%，解除硬性禁选并保留伤病风险折算`;
    } else {
      note = `挂Q历史出战评估（本季出勤 ${profile.playedGames}/${profile.teamGames} 即 ${attPct}%${qGames + probGames > 0 ? `、${qDesc}` : ''}、${streakDesc}）：推断出战率 ${Math.round(chance * 100)}%，高风险不纳入推荐阵容`;
    }
  }

  return {
    chance,
    absenceShare,
    hardExclude,
    habitualQIronman,
    profileApplied: Boolean(profile),
    note,
  };
}

/**
 * 统一的「核心回归对近 6 场虚高样本的稀释回调」计算器（供本季逐场日志与首发情境库共用）：
 * 当某核心在近 6 场曾缺阵、无核心均分显著高于同场均分时，按虚高比例温和回调（封顶 -10%）。
 */
export function evaluateStarReturnDilution({ records, recent6, recent6Avg, isStarPresent, starId, starName }) {
  const missedIn6 = recent6.filter(item => !isStarPresent(item)).length;
  if (missedIn6 < 1) return null;
  const withStar = [];
  const withoutStar = [];
  for (const item of records) {
    (isStarPresent(item) ? withStar : withoutStar).push(item.bao5);
  }
  if (withStar.length < 3 || withoutStar.length < 1) return null;
  const avgWith = withStar.reduce((s, v) => s + v, 0) / withStar.length;
  const avgWithout = withoutStar.reduce((s, v) => s + v, 0) / withoutStar.length;
  if (!(avgWithout > avgWith && avgWith > 10)) return null;
  const inflation = (missedIn6 / 6) * (avgWithout - avgWith) / Math.max(15, recent6Avg);
  if (inflation < 0.02) return null;
  return {
    factor: Number(clamp(1 - inflation * 0.65, 0.90, 1).toFixed(3)),
    inflation: Number(inflation.toFixed(3)),
    starId,
    starName,
    missedInLast6: missedIn6,
    withoutCount: withoutStar.length,
    avgWith: round(avgWith),
    avgWithout: round(avgWithout),
  };
}

/**
 * 核心队友回归球权稀释索引（On/Off 校准）：
 * 当同队高产核心（本季出场 >= 5 场且场均 BAO5 >= 38）在球员近 6 场比赛中曾缺阵、
 * 且本场预计健康（或惯性挂Q大概率出战 >= 65%）时，按本季真实「无核心 vs 有核心」分差温和回调近 6 场虚高部分。
 */
function buildStarReturnIndex(players, injuries, siteInjuries, injuryPlayProfiles = null) {
  const result = new Map();
  const logPlayers = loadCurrentSeasonLogsCached();
  const entries = Object.entries(logPlayers);
  if (!entries.length) return result;

  const rosterById = new Map((players ?? []).map(p => [String(p.id), p]));
  const parsed = [];
  for (const [id, entry] of entries) {
    const rawLogs = Array.isArray(entry?.logs) ? entry.logs : [];
    const logs = rawLogs
      .filter(l => Number(l?.minutes) > 0 && l?.date)
      .map(l => ({
        date: String(l.date).slice(0, 10),
        bao5: Number.isFinite(Number(l.bao5)) ? Number(l.bao5) : calcBao5Score(l),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (!logs.length) continue;
    const avg = logs.reduce((s, l) => s + l.bao5, 0) / logs.length;
    const roster = rosterById.get(String(id));
    const team = String(roster?.team ?? entry?.team ?? '').toUpperCase();
    if (!team) continue;
    parsed.push({
      id: String(id),
      name: roster?.name ?? entry?.nameCn ?? entry?.nameEn ?? String(id),
      team,
      logs,
      avg,
      dates: new Set(logs.map(l => l.date)),
    });
  }

  const starsByTeam = new Map();
  for (const p of parsed) {
    if (p.avg < 38 || p.logs.length < 5) continue;
    const injury = siteInjuries ? injuryForPlayer(injuries, p.id) : null;
    const assess = siteInjuries ? assessPlayerInjury(injury, p.id, injuryPlayProfiles) : { chance: 0.97 };
    if (assess.chance < 0.65) continue;
    if (!starsByTeam.has(p.team)) starsByTeam.set(p.team, []);
    starsByTeam.get(p.team).push({ ...p, avail: assess.chance });
  }

  for (const p of parsed) {
    const teamStars = (starsByTeam.get(p.team) ?? []).filter(s => s.id !== p.id);
    if (!teamStars.length || p.logs.length < 6) continue;
    const last6 = p.logs.slice(-6);
    const last6Avg = last6.reduce((s, l) => s + l.bao5, 0) / last6.length;
    let best = null;
    for (const star of teamStars) {
      const candidate = evaluateStarReturnDilution({
        records: p.logs,
        recent6: last6,
        recent6Avg: last6Avg,
        isStarPresent: l => star.dates.has(l.date),
        starId: star.id,
        starName: star.name,
      });
      if (!candidate) continue;
      // 按该核心今日实际预计出战率平滑缩放稀释幅度（健康≈100%，惯性挂Q≈80%+）
      const scaledFactor = Number((1 - (1 - candidate.factor) * clamp(star.avail, 0, 1)).toFixed(3));
      const weighted = { ...candidate, factor: scaledFactor, inflation: Number((candidate.inflation * star.avail).toFixed(3)) };
      if (!best || weighted.inflation > best.inflation) best = weighted;
    }
    if (best) result.set(p.id, best);
  }
  return result;
}

export function buildDashboardData({ players, schedule, injuries, odds, playsportOdds = [], defense, calibrationFactor = 1, mode = 'lowRisk', customWeights = null, lineupFeedback = null }) {
  const weights={...(MODEL_MODES[mode]??MODEL_MODES.lowRisk),...(customWeights??{})};
  const calibrationForPhase = phase => typeof calibrationFactor === 'number'
    ? calibrationFactor
    : Number(calibrationFactor?.[phase] ?? 1);
  const games = Array.isArray(schedule) ? schedule : schedule.games ?? [];
  const now=Date.now();
  const upcoming=games.filter(g=>g.status!==3&&new Date(g.utc).getTime()>now);
  const usePreseason=upcoming.some(isPreseasonGame);
  const phaseGames=upcoming.filter(g=>isPreseasonGame(g)===usePreseason);
  const candidateDates=[...new Set(phaseGames.map(g=>g.date))].sort();
  // BAO5 以当日首场比赛开赛前 15 分钟作为整日 DDL；一旦已过首场 DDL，当日阵容已冻结不可改，
  // 直接从下一个尚未进入 DDL 的比赛日（如 12/02）开始计算与推荐。
  const unlockedDates=candidateDates.filter(dateKey=>{
    const dayGames=games.filter(g=>g.date===dateKey&&isPreseasonGame(g)===usePreseason);
    const firstTipMs=Math.min(...dayGames.map(g=>new Date(g.utc).getTime()));
    return Number.isFinite(firstTipMs)&&firstTipMs-15*60_000>now;
  });
  const slateKeys = (unlockedDates.length ? unlockedDates : candidateDates).slice(0, 7);
  const allOdds = Array.isArray(odds) ? odds : odds.fixtures ?? odds;
  const fallbackOdds = Array.isArray(playsportOdds) ? playsportOdds : [];
  const defenseRows = Array.isArray(defense)
    ? defense
    : parseCsv(defense);
  const defenseIndex=buildDefenseRankIndex(defenseRows);
  const playerPositionIndex=loadPlayerPositionIndex();
  const playersById=new Map((players??[]).map(item=>[String(item.id),item]));
  const popularityIndex=buildPopularityIndex(lineupFeedback);
  const injuryPlayProfiles=buildInjuryPlayProfileIndex({dateKey:slateKeys[0]??null,players,schedule:games});
  const replacementIndex=buildReplacementIndex(players,injuries,playerPositionIndex,injuryPlayProfiles);
  const usageRedistributionIndex=buildUsageRedistributionIndex(players,injuries,injuryPlayProfiles,slateKeys[0]??null);
  const starReturnCache=new Map();
  const getStarReturnIndex=usable=>{
    const key=Boolean(usable);
    if(!starReturnCache.has(key))starReturnCache.set(key,buildStarReturnIndex(players,injuries,key,injuryPlayProfiles));
    return starReturnCache.get(key);
  };
  const regularScoresByPosition = new Map();
  for (const player of players) {
    const loggedAverage=Number(player.currentSeasonStats?.averageFantasy);
    const score=loggedAverage>0?loggedAverage:statScore(player)>0?statScore(player):Number(player.historicalStats?.averageFantasy);
    if (!(Number.isFinite(score) && score > 0)) continue;
    const key = player.position === 'back' ? 'back' : 'front';
    regularScoresByPosition.set(key, [...(regularScoresByPosition.get(key) ?? []), score]);
  }
  const positionBaselines = Object.fromEntries([...regularScoresByPosition].map(([position, scores]) => {
    scores.sort((a, b) => a - b);
    const middle = Math.floor(scores.length / 2);
    return [position, scores.length % 2 ? scores[middle] : (scores[middle - 1] + scores[middle]) / 2];
  }));
  const slates = slateKeys.map(dateKey => {
    // Keep the full date's slate so the lock cutoff remains the first tip-off,
    // even if a frequent polling run occurs after an early game has begun.
    const dayGames = games.filter(g => g.date === dateKey && isPreseasonGame(g)===usePreseason);
    const preseason=dayGames.some(isPreseasonGame);
    const teams = new Set(dayGames.flatMap(g => [g.home, g.away]));
    const priorGameByTeam = new Map();
    for (const game of games.filter(g => g.status === 3 && !isPreseasonGame(g) && g.date < dateKey)) {
      for (const team of [game.home, game.away]) {
        if (!priorGameByTeam.has(team) || priorGameByTeam.get(team) < game.date) priorGameByTeam.set(team, game.date);
      }
    }
    const gameOdds = dayGames.map(g => findOddsWithFallback(allOdds, fallbackOdds, g)).filter(Boolean);
    const scoredGames=dayGames.map(g=>({...g,...getGameLines(findOddsWithFallback(allOdds,fallbackOdds,g),g)}));
    const siteInjuries = siteInjuryReportUsable(injuries,dateKey);
    const slateInjuryProfiles=dateKey===slateKeys[0]?injuryPlayProfiles:buildInjuryPlayProfileIndex({dateKey,players,schedule:games});
    const starReturnIndex=preseason?null:getStarReturnIndex(siteInjuries);
    const advancedContextIndex=preseason?null:buildAdvancedContextForSlate({dateKey,players,injuries,siteInjuries,scoredGames,injuryPlayProfiles:slateInjuryProfiles});
    // Plan G ①② + Plan I：预计算「近 10 场指数衰减 EWMA (0.72)」「近一周(3场)涨跌双向判别档案」与「队内本季产出排名 teamRank」
    const ewmaRecentIndex=new Map();
    const momentumProfileIndex=new Map();
    const teamRankIndex=new Map();
    if(!preseason){
      const logPlayers=loadCurrentSeasonLogsCached();
      for(const p of players){
        const pid=String(p.id);
        const entry=logPlayers?.[pid];
        const logs=(entry?.logs??[]).filter(g=>(!g.seasonType||g.seasonType==='regular')&&Number(g.minutes??0)>0&&String(g.date??'').slice(0,10)<dateKey);
        if(logs.length>=3){
          const tail=logs.slice(-10);
          let num=0,den=0,w=1;
          for(let i=tail.length-1;i>=0;i--){
            const sc=Number(tail[i].bao5??calcBao5Score(tail[i]));
            if(Number.isFinite(sc)){num+=sc*w;den+=w;}
            w*=0.72;
          }
          if(den>0)ewmaRecentIndex.set(pid,Number((num/den).toFixed(2)));
          if(logs.length>=6){
            const scAll=logs.map(g=>Number(g.bao5??calcBao5Score(g)));
            const minAll=logs.map(g=>Number(g.minutes??0));
            const stkAll=logs.map(g=>3*Number(g.steals??0)+3*Number(g.blocks??0));
            const seasonAvg=scAll.reduce((a,b)=>a+b,0)/scAll.length;
            const seasonMin=minAll.reduce((a,b)=>a+b,0)/minAll.length;
            const seasonStk=stkAll.reduce((a,b)=>a+b,0)/stkAll.length;
            const last3Avg=scAll.slice(-3).reduce((a,b)=>a+b,0)/3;
            const last3Min=minAll.slice(-3).reduce((a,b)=>a+b,0)/3;
            const last3Stk=stkAll.slice(-3).reduce((a,b)=>a+b,0)/3;
            const lift=last3Avg-seasonAvg;
            const minLift=last3Min-seasonMin;
            const stocksShare=lift>0?(last3Stk-seasonStk)/lift:0;
            momentumProfileIndex.set(pid,{
              last3Avg:Number(last3Avg.toFixed(2)),
              lift:Number(lift.toFixed(2)),
              minLift:Number(minLift.toFixed(2)),
              stocksShare:Number(stocksShare.toFixed(3)),
            });
          }
        }
      }
      const byTeam=new Map();
      for(const p of players){
        if(p.active===false||!p.team)continue;
        const avg=Number(p.currentSeasonStats?.averageFantasy??statScore(p)??0);
        if(!byTeam.has(p.team))byTeam.set(p.team,[]);
        byTeam.get(p.team).push({id:String(p.id),avg});
      }
      for(const list of byTeam.values()){
        list.sort((a,b)=>b.avg-a.avg);
        list.forEach((item,idx)=>teamRankIndex.set(item.id,idx+1));
      }
    }
    const slatePlayers=players.filter(p=>p.active!==false&&teams.has(p.team));
    const candidates = slatePlayers.map(p =>
      scorePlayer(p, { dateKey, dayGames, gameOdds, injuries, siteInjuries, defenseRows, defenseIndex, positionEstimate:playerPositionIndex.get(String(p.id))??null, positionIndex:playerPositionIndex, replacementIndex, usageRedistributionIndex, starReturnIndex, advancedContextIndex, injuryPlayProfiles:slateInjuryProfiles, ewmaRecentIndex, momentumProfileIndex, teamRankIndex, playersById, popularityIndex, calibrationFactor:calibrationForPhase(preseason?'preseason':'regular'), preseason, priorTeamGameDate:priorGameByTeam.get(p.team)??null, weights, players, lineupFeedback, positionBaselines })
    );
    // 背包 DP 在优化总预计分时已天然衡量「分/能量」，不再对低能量叠加双重性价比加权；
    // 改为仅在选阵评分上对 <=15 能量的低分钟（<20m）或高波动（近 6 场 CV > 40%）边缘底薪加温和防爆雷折扣（预计分展示不变）。
    for(const p of candidates){
      const energy=Number(p.energy),mins=Number(p.projectedMinutes??0);
      const cv=Number(p.currentSeasonStats?.recentCoefficientOfVariation);
      let riskAdj=0;
      if(energy>0&&energy<=15){
        if(mins>0&&mins<20)riskAdj-=0.05;
        if(Number.isFinite(cv)&&cv>0.40)riskAdj-=clamp((cv-0.40)*0.25,0,0.06);
      }
      p.valueBoost=Number(riskAdj.toFixed(4));
      p.selectionScore=round(p.projected*(1+p.valueBoost));
      if(riskAdj<0)p.reasons.push(`低薪高波动防爆雷修正：能量 ${energy}，预计 ${round(mins)} 分钟${Number.isFinite(cv)?`、近6场CV ${Math.round(cv*100)}%`:''}，选阵评分 ${round(riskAdj*100)}%（预计分不变）`);
    }
    // Keep unknown-baseline players visible for diagnosis, but do not let their
    // zero score win a lineup slot through energy/tie-break behavior.
    const eligible = candidates.filter(p => !p.injury?.hardExclude && !p.noCurrentSeasonMinutes && p.baseScore > 0);
    let diversification = dayGames.length >= 8
      ? { enabled:true, slateGames:dayGames.length, maxPerGame:2 }
      : { enabled:false, slateGames:dayGames.length, maxPerGame:null };
    const diversifiedLineup=diversification.enabled?optimize(eligible,150,{maxPerGame:diversification.maxPerGame}):null;
    let lineup=diversifiedLineup??optimize(eligible);
    if(diversification.enabled&&!diversifiedLineup)diversification={enabled:false,slateGames:dayGames.length,maxPerGame:null,fallbackReason:'候选不足以组成分散阵容'};
    // Plan G ③：两周前五 96.4% 必带 >=40 能核心；若优化器陷入「0高+5中」且带核心方案预计差距 <=5.0 分，则采用核心锚点阵容
    if(!preseason&&lineup?.players?.length===5&&lineup.players.every(p=>Number(p.energy)<40)){
      const highStars=eligible.filter(p=>Number(p.energy)>=40&&Number(p.chance??1)>=0.90).sort((a,b)=>Number(b.selectionScore??b.projected)-Number(a.selectionScore??a.projected)).slice(0,12);
      let bestStarLineup=null;
      for(const star of highStars){
        const remCap=150-Number(star.energy);
        const others=eligible.filter(p=>String(p.id)!==String(star.id));
        const starFront=star.position==='front'?1:0;
        const maxPerGame=diversification.enabled?diversification.maxPerGame:0;
        for(const targetFront of [2,3]){
          const needF=targetFront-starFront,needB=5-targetFront-(1-starFront);
          if(needF<0||needB<0)continue;
          const dp=Array.from({length:needF+1},()=>Array.from({length:needB+1},()=>Array(remCap+1).fill(null)));
          dp[0][0][0]={score:Number(star.selectionScore??star.projected),players:[star]};
          for(const p of others){
            const isF=p.position==='front',cost=Number(p.energy);
            if(cost>remCap)continue;
            for(let f=needF;f>=0;f--)for(let b=needB;b>=0;b--)for(let e=remCap-cost;e>=0;e--){
              const pf=f-(isF?1:0),pb=b-(isF?0:1);
              if(pf<0||pb<0)continue;
              const prior=dp[pf][pb][e];if(!prior)continue;
              if(maxPerGame&&p.gameId&&prior.players.filter(x=>String(x.gameId??'')===String(p.gameId)).length>=maxPerGame)continue;
              const next={score:prior.score+Number(p.selectionScore??p.projected),players:[...prior.players,p]};
              if(!dp[f][b][e+cost]||next.score>dp[f][b][e+cost].score)dp[f][b][e+cost]=next;
            }
          }
          for(let e=0;e<=remCap;e++){
            const item=dp[needF][needB][e];
            if(item&&(!bestStarLineup||item.score>bestStarLineup.selectionExpected)){
              bestStarLineup={players:[...item.players].sort((a,b)=>b.projected-a.projected),expected:round(item.players.reduce((s,x)=>s+x.projected,0)),selectionExpected:round(item.score),energy:Number(star.energy)+e,energyCap:150,formation:`${targetFront}前${5-targetFront}后`};
            }
          }
        }
      }
      if(bestStarLineup&&bestStarLineup.selectionExpected>=lineup.selectionExpected-5.0){
        lineup=bestStarLineup;
      }
    }
    const efficientLineup = preseason ? optimize(eligible, 0.9) : null;
    const startMs = Math.min(...dayGames.map(g => new Date(g.utc).getTime()));
    return {
      dateKey, games: scoredGames, candidates: candidates.length, phase:preseason?'Preseason':'Regular Season', diversification,
      players: [...candidates].sort((a,b)=>b.projected-a.projected),
      injuryMeta: { date: injuries.serverDate??injuries.date, available: siteInjuries, note: siteInjuries ? '健康状态采用每日一阵网站伤病报告' : '没有可用的每日一阵伤病报告；未应用伤病限制' },
      oddsMeta: gameOdds.length ? { updatedAt: gameOdds[0].updatedAt, count: gameOdds.length } : null,
      lineup, efficientLineup, startMs, lockedAt: startMs - 15 * 60_000,
    };
  });
  return { slates, mode, modeLabel:weights.label, weights, modes:MODEL_MODES };
}

function scorePlayer(p, { dateKey, dayGames, gameOdds, injuries, siteInjuries, defenseRows, defenseIndex, positionEstimate, positionIndex, replacementIndex, usageRedistributionIndex=null, starReturnIndex=null, advancedContextIndex=null, injuryPlayProfiles=null, ewmaRecentIndex=null, momentumProfileIndex=null, teamRankIndex=null, playersById, popularityIndex, calibrationFactor, preseason, priorTeamGameDate, weights, players, lineupFeedback, positionBaselines }) {
  const currentStatBase = statScore(p);
  const currentSeasonStats=p.currentSeasonStats;
  const currentSeasonAverage=Number(currentSeasonStats?.averageFantasy);
  const hasCurrentSeasonLog=Number(currentSeasonStats?.games)>0;
  const currentSampleCount=hasCurrentSeasonLog?Number(currentSeasonStats.games):Number(p.gamesPlayed??0);
  const historicalAverage = Number(p.historicalStats?.averageFantasy);
  const preseasonAverage = Number(p.preseasonStats?.averageFantasy);
  const hasHistoricalAverage = Number.isFinite(historicalAverage) && historicalAverage > 0;
  const hasPreseasonAverage = Number.isFinite(preseasonAverage) && preseasonAverage > 0;
  const hasRegularBaseline = currentStatBase > 0 || hasHistoricalAverage;
  const positionBaseline = positionBaselines?.[p.position === 'back' ? 'back' : 'front'] ?? 0;
  const hasPreseasonSample = Number(p.preseasonStats?.games) > 0 && p.preseasonStats?.averageFantasy != null && Number.isFinite(Number(p.preseasonStats.averageFantasy));
  const useRookiePrior = !hasRegularBaseline && hasPreseasonSample && positionBaseline > 0;
  const observedCurrentAverage=currentSeasonAverage>0?currentSeasonAverage:currentStatBase;
  const shrinkPrior=positionBaseline>0?positionBaseline:hasHistoricalAverage?historicalAverage:0;
  // The old one-game positional prior pulled established stars too far toward
  // the league median. Keep a small prior when current-season logs exist.
  const priorStrength=hasCurrentSeasonLog?0.25:1;
  const statBase=observedCurrentAverage>0&&currentSampleCount>0&&shrinkPrior>0
    ?(observedCurrentAverage*currentSampleCount+shrinkPrior*priorStrength)/(currentSampleCount+priorStrength)
    :observedCurrentAverage>0?observedCurrentAverage:hasHistoricalAverage?historicalAverage:useRookiePrior?positionBaseline:hasPreseasonAverage?preseasonAverage:0;
  const baselineSource=observedCurrentAverage>0?`本赛季数据${currentSampleCount>0&&shrinkPrior>0?`（向同位置中位数收缩，先验 ${priorStrength} 场）`:''}`:hasHistoricalAverage?p.historicalStats.source??`${p.historicalStats.season??'上赛季'}常规赛近 ${p.historicalStats.games} 场`:useRookiePrior?`${p.position==='back'?'后场':'前场'}常规赛中位数先验`:hasPreseasonAverage?'季前赛样本':'没有可用球员得分样本';
  const opponentGame = dayGames.find(g => g.home === p.team || g.away === p.team);
  const opponent = opponentGame ? (opponentGame.home === p.team ? opponentGame.away : opponentGame.home) : null;
  const matchup = opponent ? positionMatchup(defenseRows, opponent, p, positionEstimate, defenseIndex) : { positions: [], positionWeights:{}, rank: null, signal: 0, teams: 0 };
  const matchupWeight=Math.max(0,Number(weights.matchup)||0);
  const matchupFactor=matchup.teams?clamp(1+matchup.signal*matchupWeight,1-matchupWeight,1+matchupWeight):1;
  const matchupPositionLabel=Object.entries(matchup.positionWeights??{}).map(([position,share])=>`${position} ${Math.round(Number(share)*100)}%`).join('/');
  const odds = gameOdds.find(x => x.participant1Abbr === p.team || x.participant2Abbr === p.team);
  const totalLine = mainTotal(odds);
  const totalFactor = totalLine ? clamp(1 + (totalLine - 220) / 220 * weights.odds*2, 1-weights.odds, 1+weights.odds) : 1;
  const injury = siteInjuries ? injuryForPlayer(injuries,p.id) : null;
  if(injury){const injuredPlayer=playersById?playersById.get(String(p.id)):(players??[]).find(x=>String(x.id)===String(p.id));injury.team??=injuredPlayer?.team;injury.position??=injuredPlayer?.positionRaw;}
  const injuryAssess = siteInjuries ? assessPlayerInjury(injury, p.id, injuryPlayProfiles) : { chance: 0.97, absenceShare: 0.03, hardExclude: false, habitualQIronman: false, note: null };
  const chance = injury ? injuryAssess.chance : 0.97;
  const effectiveHardExclude = injury ? injuryAssess.hardExclude : false;
  const injuryFactor=injury?Math.max(0,1-(1-chance)*weights.injury):1;
  const historyMatchup=opponent?matchupSignal(p.name??p.nameCn,TEAM_CN[opponent],{nameEn:p.englishName,bao5Id:p.id,playerTeamCn:TEAM_CN[p.team]}):{available:false,reason:'无法识别对手球队'};
  // Convert the bounded relative-strength percentage to the same point scale
  // as the baseline before blending it with the other signals.
  const historySignal=historyMatchup.available?statBase*(1+historyMatchup.signal):null;
  const resolvedPopularityIndex=popularityIndex??buildPopularityIndex(lineupFeedback);
  const crowdPick=resolvedPopularityIndex.get(String(p.id))??{selections:0,averagePoints:0,signal:0};
  const preseasonStats=p.preseasonStats;
  const hasCurrentSeasonSample=currentStatBase>0||Number(p.gamesPlayed??0)>0||hasCurrentSeasonLog;
  const loggedRecentAverage=ewmaRecentIndex?.get(String(p.id))??currentSeasonStats?.recentAverageFantasy;
  const rawRecentSignal=hasCurrentSeasonLog&&loggedRecentAverage!=null&&Number.isFinite(Number(loggedRecentAverage))?Number(loggedRecentAverage):hasCurrentSeasonSample?(p.recentAverage!=null&&Number.isFinite(Number(p.recentAverage))?Number(p.recentAverage):null):hasPreseasonSample?(
    preseasonStats.recentAverageFantasy != null && Number.isFinite(Number(preseasonStats.recentAverageFantasy))
      ? 0.65*Number(preseasonStats.recentAverageFantasy)+0.35*Number(preseasonStats.averageFantasy)
      : Number(preseasonStats.averageFantasy)
  ):(p.recentAverage!=null&&Number.isFinite(Number(p.recentAverage))?Number(p.recentAverage):null);
  const advCtx=!preseason?(advancedContextIndex?.get(String(p.id))??null):null;
  const starReturn=hasCurrentSeasonLog&&!preseason?(starReturnIndex?.get(String(p.id))??null):null;
  const starReturnFactor=advCtx?.recentDilutionFactor!=null&&advCtx.recentDilutionFactor<1?advCtx.recentDilutionFactor:(starReturn?.factor??1);
  // Plan I：近一周（近3场）涨跌双向判别器
  // - 假涨回跌（无时间涨 / 抢断盖帽虚火 / 大哥复出收球权）：近期权重从 0.30 强压至 0.10，防追假涨；
  // - 真涨延续（无大哥复出 + 时间跃升 >=+3.5m + 基本盘驱动）：近期权重温和升至 0.36~0.40，并轻度融合近3场脉冲。
  const mom=(!preseason&&hasCurrentSeasonLog)?(momentumProfileIndex?.get(String(p.id))??null):null;
  const isHotLift=Boolean(mom&&mom.lift>=4.0);
  const isFakeHot=isHotLift&&(starReturnFactor<0.985||mom.minLift<1.0||(mom.minLift<2.0&&mom.stocksShare>=0.35));
  const isTrueRise=isHotLift&&!isFakeHot&&starReturnFactor>=0.99&&mom.minLift>=3.5&&mom.stocksShare<0.30;
  const blendedRawRecent=(isTrueRise&&rawRecentSignal!=null&&mom?.last3Avg!=null)
    ?(0.72*rawRecentSignal+0.28*mom.last3Avg)
    :rawRecentSignal;
  const recentSignal=blendedRawRecent==null?null:blendedRawRecent*starReturnFactor;
  const preseasonGames=Number(preseasonStats?.games??0);
  const baseRecentWeight=Math.max(0,Number(weights.recent)||0);
  const adaptiveRecentWeight=isFakeHot
    ?Math.min(baseRecentWeight,0.10)
    :isTrueRise
      ?clamp(baseRecentWeight+(mom.minLift-3.0)*0.015,baseRecentWeight,0.40)
      :baseRecentWeight;
  const recentWeight=(!hasCurrentSeasonLog&&!hasCurrentSeasonSample&&hasPreseasonSample)
    ?(useRookiePrior?Math.min(0.5,0.35+0.03*Math.max(0,Math.min(5,preseasonGames-1))):baseRecentWeight*Math.min(1,preseasonGames/2))
    :adaptiveRecentWeight;
  const activeSignals=[{value:recentSignal,weight:recentWeight,kind:'recent'},{value:historySignal,weight:weights.history,kind:'history'}].filter(s=>s.value!=null);
  const baselineWeight=Math.max(0,1-activeSignals.reduce((sum,s)=>sum+s.weight,0));
  const personalized=statBase*baselineWeight+activeSignals.reduce((sum,s)=>sum+s.value*s.weight,0);
  const popularityFactor=1+crowdPick.signal*weights.crowd;
  const currentSeasonMinutes=Number(currentSeasonStats?.recentAverageMinutes??currentSeasonStats?.averageMinutes??0);
  const opportunity=siteInjuries?replacementOpportunity(p,players,injuries,positionIndex,weights.replacement,replacementIndex):{addedMinutes:0,missingTeammates:0};
  const projectedMinutes=currentSeasonMinutes>0?Math.min(40,currentSeasonMinutes+opportunity.addedMinutes):0;
  const teamRank=teamRankIndex?.get(String(p.id))??99;
  const minElasticity=teamRank<=3?0.65:0.45;
  const minCap=teamRank<=3?1.18:1.12;
  const minutesFactor=currentSeasonMinutes>0?clamp(1+(projectedMinutes/currentSeasonMinutes-1)*minElasticity,1,minCap):1;
  const noCurrentSeasonMinutes=!preseason&&Boolean(priorTeamGameDate)&&Number(p.gamesPlayed??0)===0&&!(hasCurrentSeasonLog&&currentSeasonMinutes>0);
  // 方案 B + 高阶情境：16 分钟轮换门槛 + 个人化背靠背趋势（核心轮休接管球权时豁免常规 B2B 扣分）+ 首发组合/核心缺阵球权趋势 + 让分胜负趋势
  const lowMinutesRatio=hasCurrentSeasonLog?clamp((16-projectedMinutes)/16,0,0.5)*Math.min(1,Number(currentSeasonStats.recentGames??currentSeasonStats.games)/3):0;
  const rotationFactor=1-lowMinutesRatio;
  const isBackToBack=!preseason&&Boolean(priorTeamGameDate)&&Math.round((Date.parse(`${dateKey}T00:00:00Z`)-Date.parse(`${priorTeamGameDate}T00:00:00Z`))/86_400_000)===1;
  const b2bFactor=!isBackToBack?1:advCtx?.alphaOutTakeover?1:(advCtx?.customB2bFactor??0.95);
  // 核心缺阵球权爆发红利：扣除 minutesFactor 已给过的分钟增幅，只补足纯球权/助攻率跃升趋势（最高额外 +16%），再叠加常规首发搭档协同微调
  const extraTakeoverBoost=advCtx?.lineupTakeoverBoost>0?clamp(advCtx.lineupTakeoverBoost-Math.max(0,minutesFactor-1),0,0.16):0;
  // 跨位置核心球权释放（Usage Redistribution）：按球队主力总产出占比（vacatedTeamShare）与
  // 队内剩余健康全明星人数（activeStarCount）自适应调节幅度：
  // 单核队（如马刺缺文班）释出占比高、剩余核少 → 涨幅大；多核队（如 76 人四巨头仅缺 1 人）→ 涨幅收敛。
  const usageInfo=(!preseason&&siteInjuries&&usageRedistributionIndex)?(usageRedistributionIndex.get(String(p.id))??null):null;
  const rawUsageBoost=usageInfo?.rawBoost??0;
  const usageCap=usageInfo?.dynamicCap??0;
  const netUsageBoost=rawUsageBoost>0?clamp(rawUsageBoost-Math.max(0,minutesFactor-1)*0.6-extraTakeoverBoost,0,usageCap):0;
  const usageFactor=Number((1+netUsageBoost).toFixed(3));
  // Plan G ②：防止分钟加成 × 跨位球权双重乘法把中薪吹成假超巨（联合增幅超出 +10% 部分按 0.65 软折减）
  const rawJointBoostFactor=minutesFactor*usageFactor;
  const dampedJointBoostFactor=rawJointBoostFactor>1.10?(1.10+(rawJointBoostFactor-1.10)*0.65):rawJointBoostFactor;
  const lineupContextFactor=Number(((1+extraTakeoverBoost)*(advCtx?.comboSynergyFactor??1)).toFixed(3));
  const gameScriptFactor=advCtx?.gameScriptFactor??1;
  const projectionTailFactor=totalFactor*injuryFactor*dampedJointBoostFactor*lineupContextFactor*gameScriptFactor*popularityFactor*rotationFactor*b2bFactor*(preseason?0.84:1)*(noCurrentSeasonMinutes?0:1);
  const rawProjected=personalized*matchupFactor*projectionTailFactor;
  const recentCv=Number(currentSeasonStats?.recentCoefficientOfVariation);
  const projected=rawProjected;
  const statForecast=projectStatForecast({currentSeasonStats,statBase,baselineWeight,activeSignals,personalized,projected:round(projected)});
  const reasons = [
`球员基准 ${round(statBase)} 分（${baselineSource}）；${hasPreseasonSample?`季前赛 ${preseasonStats.games} 场场均 ${round(preseasonStats.averageFantasy)} 分${preseasonStats.recentAverageFantasy!=null?`，最近 3 场均值 ${round(preseasonStats.recentAverageFantasy)} 分`:''}${preseasonStats.averageMinutes!=null?`、场均 ${round(preseasonStats.averageMinutes)} 分钟`:''}${preseasonStats.source?`（${preseasonStats.source}）`:''}${useRookiePrior?'，无常规赛记录，季前赛高权重参考':hasCurrentSeasonSample?'，本季样本优先':'，本季尚无数据，近期表现加权参考'}，近期权重 ${Math.round(recentWeight*100)}%`:recentSignal==null?'BAO5 未提供近期逐场样本，近期权重暂回落到场均':`近期状态 ${round(recentSignal)} 分，权重 ${Math.round(recentWeight*100)}%`}；${historyMatchup.available?`历史对阵 ${Math.round(historyMatchup.signal*100)}%，${historyMatchup.games} 场有效样本，${historyMatchup.detail}；按 ${Math.round(weights.history*100)}% 权重参与`:`历史对阵数据暂不可用（${historyMatchup.reason}），按中性值处理`}`,
    matchup.teams ? `${opponent} 对 ${matchupPositionLabel||matchup.positions.join('/')} 的 PTS 防守位次 ${round(matchup.rank)}（按球员位置分钟占比加权，${round((matchup.teams+1)/2)} 为中性）按 ${Math.round(matchupWeight*100)}% 权重调整` : '对位样本未匹配，按中性值处理',
    hasCurrentSeasonLog?`本赛季 ${currentSeasonStats.season} 已有 ${currentSeasonStats.games} 场日志；最近 ${currentSeasonStats.recentGames} 场均分 ${round(currentSeasonStats.recentAverageFantasy)}、样本标准差 ${Number.isFinite(Number(currentSeasonStats.recentStdDevFantasy))?round(currentSeasonStats.recentStdDevFantasy):'—'}、CV ${Number.isFinite(recentCv)?`${Math.round(recentCv*100)}%`:'—'}、均分钟 ${round(currentSeasonStats.recentAverageMinutes)}，近期权重 ${Math.round(recentWeight*100)}%`:noCurrentSeasonMinutes?`球队已于 ${priorTeamGameDate} 打过本赛季比赛，但球员本赛季累计出场仍为 0；上赛季均分不再用于推荐，待出现本赛季上场记录后恢复`:'本赛季还没有可用的近期逐场日志',
    lowMinutesRatio>0?`近期上场时间偏少（约 ${round(currentSeasonMinutes)} 分钟/场，低于 16 分钟门槛，${currentSeasonStats.recentGames??currentSeasonStats.games} 场样本），预计分按轮换风险下调 ${Math.round(lowMinutesRatio*100)}%`:'近期上场时间未触发轮换风险下调',
    isBackToBack?(advCtx?.alphaOutTakeover?`球队背靠背作战（前一日 ${priorTeamGameDate} 已赛），但因同队头号核心轮休缺阵、本人承担主攻球权，豁免常规背靠背折损`:`球队背靠背作战（前一日 ${priorTeamGameDate} 已赛）${advCtx?.b2bNote?`（${advCtx.b2bNote}）`:''}，应用背靠背系数 ${Math.round(b2bFactor*100)}%`):'非背靠背比赛，无体能折损',
    advCtx?.lineupNote?`${advCtx.lineupNote}${extraTakeoverBoost>0?`；扣除分钟增幅后额外计入球权接管趋势 +${Math.round(extraTakeoverBoost*100)}%`:''}`:(starReturn?`核心队友回归球权回调：${starReturn.starName}本场健康出战，近 6 场含 ${starReturn.missedInLast6} 场其缺阵样本（无核心均分 ${starReturn.avgWithout} vs 同场均分 ${starReturn.avgWith}），近期状态折算 ${Math.round((starReturnFactor-1)*100)}%`:'首发组合与核心在场状态正常，无异常小样本偏移'),
    advCtx?.gameScriptNote??'盘口让分与历史胜负分距未触发额外偏移',
    totalLine ? `盘口总分 ${totalLine}，仅作小幅比赛环境修正` : '没有可用总分盘口',
    injury ? (injuryAssess.note ? `BAO5 网站伤病状态：${injury.label ?? injury.key}；${injuryAssess.note}` : `BAO5 网站伤病状态：${injury.label ?? injury.key}；${effectiveHardExclude?'健康风险过高，禁止入选阵容':`折算出场概率约 ${Math.round(chance*100)}%`}`) : siteInjuries ? 'BAO5 网站报告未限制该球员，按可出战处理' : '没有近期 BAO5 网站伤病报告，按默认可出战概率处理',
    opportunity.addedMinutes>0?`队友缺阵预计释放 ${round(opportunity.addedMinutes)} 分钟，本人预计上场 ${round(projectedMinutes)} 分钟，按边际递减弹性(0.65)修正 +${Math.round((minutesFactor-1)*100)}%（最多 +18%）`:'没有同队缺阵球员释放出可分配的相近位置分钟',
    netUsageBoost>0.004
      ? `跨位置核心球权释放（${usageInfo.archetypeLabel} · 剩余${usageInfo.activeStarCount}核）：同队 ${usageInfo.missingStars.map(s=>`${s.name}(${s.label})`).join('、')} 释出全队主力 ${Math.round(usageInfo.vacatedTeamShare*100)}% 产出，本人承接约 ${Math.round(usageInfo.share*100)}% 份额，净球权红利 +${Math.round(netUsageBoost*100)}%（理论 +${Math.round(rawUsageBoost*100)}%，已扣除分钟与接管重叠）`
      : rawUsageBoost>0.004
        ? `跨位置球权防重计说明：同队核心 ${usageInfo.missingStars.map(s=>`${s.name}(${s.label})`).join('、')} 缺阵（理论跨位球权 +${Math.round(rawUsageBoost*100)}%），该球权红利已由上方「真实无核接管趋势（+${Math.round(extraTakeoverBoost*100)}%）」或「替补分钟增幅（+${Math.round((minutesFactor-1)*100)}%）」全额覆盖，不再重复叠加`
        : '未触发同队高产核心跨位置球权释放（无达标高产核心缺阵，或本人非主要球权承接位）',
    `球员分预测直接使用逐球员统计与角色分钟，不套用个人阵容总分校准；当前阵容校准参考值 ${Number(calibrationFactor).toFixed(3)}`,
    crowdPick.selections?`总榜前五历史选人偏好：${crowdPick.selections} 次入选，平均贡献 ${crowdPick.averagePoints} 分；轻量修正 ${Math.round(crowdPick.signal*weights.crowd*100)}%`:'暂无已揭晓前五阵容样本，不应用选人偏好修正',
    '低能量性价比修正按当日候选池计算；预计得分仍独立展示',
    preseason?'季前赛预计出场时间不稳定，统一预留 16% 轮换风险折扣':'常规赛不应用季前赛轮换折扣',
  ];
  const gameId=opponentGame?String(opponentGame.gameId??opponentGame.id??`${opponentGame.date}:${opponentGame.home}:${opponentGame.away}`):null;
  const roundedMinutesFactor=round(minutesFactor);
  const scoreComponents={
    observedCurrentAverage:round(observedCurrentAverage),currentSampleCount,shrinkPrior:round(shrinkPrior),priorStrength,
    recentSignal:recentSignal==null?null:round(recentSignal),recentWeight,
    historySignal:historySignal==null?null:round(historySignal),historyWeight:weights.history,
    matchupFactor:Number(matchupFactor.toFixed(3)),matchupWeight,matchupPositions:matchup.positions,matchupPositionWeights:matchup.positionWeights??{},matchupPositionSource:matchup.positionSource??null,matchupPositionBasis:matchup.positionBasis??null,matchupPrimaryPosition:matchup.primaryPosition??null,matchupPositionConfidence:matchup.positionConfidence??null,matchupRank:matchup.rank==null?null:Number(matchup.rank.toFixed(2)),matchupSignal:Number(matchup.signal.toFixed(3)),totalFactor:Number(totalFactor.toFixed(3)),injuryFactor:Number(injuryFactor.toFixed(3)),
    recentStdDevFantasy:Number.isFinite(Number(currentSeasonStats?.recentStdDevFantasy))?round(currentSeasonStats.recentStdDevFantasy):null,recentCoefficientOfVariation:Number.isFinite(recentCv)?Number(recentCv.toFixed(3)):null,
    replacementBoost:roundedMinutesFactor,opportunityMinutes:round(opportunity.addedMinutes),projectedMinutes:projectedMinutes>0?round(projectedMinutes):null,missingTeammates:opportunity.missingTeammates,
    minutesFactor:roundedMinutesFactor,usageFactor,rawUsageBoost:Number(rawUsageBoost.toFixed(3)),netUsageBoost:Number(netUsageBoost.toFixed(3)),extraTakeoverBoost:Number(extraTakeoverBoost.toFixed(3)),vacatedTeamShare:usageInfo?.vacatedTeamShare??0,usageShare:usageInfo?.share!=null?Number(usageInfo.share.toFixed(3)):0,vacatedStars:usageInfo?.missingStars?.map(s=>`${s.name}(${s.key})`)??[],lineupContextFactor,gameScriptFactor,popularityFactor:Number(popularityFactor.toFixed(3)),rotationFactor:round(rotationFactor),isBackToBack,b2bFactor,starReturnFactor,starReturn,advancedContext:advCtx?{sampleGames:advCtx.sampleGames,overallBao5Avg:advCtx.overallBao5Avg,lineupTakeoverBoost:advCtx.lineupTakeoverBoost,comboSynergyFactor:advCtx.comboSynergyFactor,alphaOutTakeover:advCtx.alphaOutTakeover,spreadToday:advCtx.spreadToday}:null,
    calibrationFactor:1,lineupCalibrationReference:Number(calibrationFactor.toFixed(3)),phaseFactor:preseason?0.84:1,
  };
  return { ...p, positionEstimate:positionEstimate??null, gameId, opponent, baseScore:round(statBase), baselineSource, regularBaselineAvailable:hasRegularBaseline, noCurrentSeasonMinutes, rotationFactor:round(rotationFactor), projectedMinutes:projectedMinutes>0?round(projectedMinutes):null, opportunityMinutes:round(opportunity.addedMinutes), scoreComponents, statForecast, rawProjected:round(rawProjected), projected:round(projected), selectionScore:round(projected), value:round(projected / Math.max(1, Number(p.energy))), chance:round(chance), matchupFactor:round(matchupFactor), totalLine, crowdPick, historyMatchupAvailable:historyMatchup.available, historyMatchupReason:historyMatchup.reason??null, injury: injury ? { label:injuryAssess.habitualQIronman?`${injury.label ?? injury.key}·惯性出战`:(injury.label ?? injury.key), detail:injury.detail, source:injury.source, hardExclude:effectiveHardExclude, habitualQIronman:injuryAssess.habitualQIronman } : null, healthLabel:injury?(injuryAssess.habitualQIronman?`${injury.label ?? '出战成疑'}(铁人${Math.round(chance*100)}%)`:injury.label ?? '伤病观察'):'无伤病报告', reasons };
}

// Decompose the existing total projection into a stat line for later loss analysis;
// this diagnostic mix is aligned to the total and does not change that total.
const FORECAST_STAT_KEYS=['points','rebounds','assists','steals','blocks','turnovers'];
function normalizeStatVector(stats,target){
  if(!stats||!FORECAST_STAT_KEYS.some(key=>stats[key]!=null)||!Number.isFinite(Number(target)))return null;
  const vector=Object.fromEntries(FORECAST_STAT_KEYS.map(key=>[key,Number(stats[key]??0)]));
  if(FORECAST_STAT_KEYS.some(key=>!Number.isFinite(vector[key])))return null;
  const total=calcBao5Score(vector);
  if(!Number.isFinite(total)||total<=0)return null;
  const scale=Number(target)/total;
  return Object.fromEntries(FORECAST_STAT_KEYS.map(key=>[key,vector[key]*scale]));
}
function projectStatForecast({currentSeasonStats,statBase,baselineWeight,activeSignals,personalized,projected}){
  const current=normalizeStatVector(currentSeasonStats?.statAverages,statBase);
  if(!current)return null;
  const blended=Object.fromEntries(FORECAST_STAT_KEYS.map(key=>[key,current[key]*baselineWeight]));
  for(const signal of activeSignals??[]){
    const source=signal.kind==='recent'?currentSeasonStats?.recentStatAverages:currentSeasonStats?.statAverages;
    const vector=normalizeStatVector(source,signal.value)??current;
    for(const key of FORECAST_STAT_KEYS)blended[key]+=vector[key]*Number(signal.weight??0);
  }
  const blendedTotal=calcBao5Score(blended);
  if(!Number.isFinite(blendedTotal)||blendedTotal<=0)return null;
  const correction=Number(personalized)/blendedTotal;
  const finalFactor=Number(personalized)>0?Number(projected)/Number(personalized):0;
  const forecast=Object.fromEntries(FORECAST_STAT_KEYS.map(key=>[key,Number((blended[key]*correction*finalFactor).toFixed(4))]));
  return {...forecast,weightedFantasyScore:round(calcBao5Score(forecast)),basis:'stat-mix-aligned-to-model-total'};
}

// Persist the pregame, player-level inputs needed for honest out-of-sample
// loss analysis after that slate settles.
export function playerForecastSnapshot(slate, roster=[]) {
  const scored=new Map((slate?.players??[]).map(player=>[String(player.id),player]));
  const games=slate?.games??[];
  const source=roster.length?roster:(slate?.players??[]);
  return source.map(player=>{
    const id=String(player.id),prediction=scored.get(id);
    const game=games.find(item=>item.home===player.team||item.away===player.team);
    const hasGame=Boolean(game);
    const opponent=game?(game.home===player.team?game.away:game.home):null;
    const projected=prediction&&Number.isFinite(Number(prediction.projected))?Number(prediction.projected):0;
    return {
      dateKey:slate?.dateKey??null,id,name:prediction?.name??player.name??player.nameCn??player.englishName??id,
      team:player.team??null,position:prediction?.position??player.position??null,positionRaw:prediction?.positionRaw??player.positionRaw??null,
      positionEstimate:prediction?.positionEstimate?{
        primary:prediction.positionEstimate.primary??null,secondary:prediction.positionEstimate.secondary??null,
        primaryPct:Number(prediction.positionEstimate.primaryPct??0),secondaryPct:Number(prediction.positionEstimate.secondaryPct??0),
        confidence:Number(prediction.positionEstimate.confidence??0),basis:prediction.positionEstimate.basis??null,
        distribution:prediction.positionEstimate.distribution??null,
      }:null,
      gameId:prediction?.gameId?String(prediction.gameId):game?String(game.gameId??game.id??game.game_id??''):null,
      opponent:prediction?.opponent??opponent,hasGame,predictionStatus:prediction?(prediction.injury?.label??'模型已评分'):hasGame?'未进入有效候选池':'当日无比赛',
      predicted:projected,rawPredicted:Number.isFinite(Number(prediction?.rawProjected))?Number(prediction.rawProjected):projected,baseScore:Number(prediction?.baseScore??0),selectionScore:Number(prediction?.selectionScore??projected),
      projectedMinutes:prediction?.projectedMinutes??prediction?.scoreComponents?.projectedMinutes??null,
      opportunityMinutes:Number(prediction?.opportunityMinutes??prediction?.scoreComponents?.opportunityMinutes??0),
      lineupEligible:Boolean(prediction&&!prediction.injury?.hardExclude&&!prediction.noCurrentSeasonMinutes&&Number(prediction.baseScore)>0),
      lossEligible:Boolean(hasGame&&prediction&&projected>0&&!prediction.noCurrentSeasonMinutes&&Number(prediction.baseScore)>0),
      noCurrentSeasonMinutes:prediction?.noCurrentSeasonMinutes===true,chance:Number(prediction?.chance??0),
      injuryStatus:prediction?.injury?.label??null,energy:Number(prediction?.energy??player.energy??0),
      scoreComponents:prediction?.scoreComponents??null,statForecast:prediction?.statForecast??null,
    };
  }).sort((a,b)=>a.id.localeCompare(b.id));
}

function buildPopularityIndex(feedback) {
  const map=new Map();
  const list=feedback?.preferences??[];
  if(!list.length)return map;
  const baseline=list.reduce((sum,x)=>sum+Number(x.averagePoints??0),0)/Math.max(1,list.length);
  for(const item of list){
    const performance=baseline>0?clamp((Number(item.averagePoints)-baseline)/baseline,-1,1):0;
    map.set(String(item.playerId),{selections:item.selections,averagePoints:item.averagePoints,signal:clamp((Number(item.selectionRate??0)-.2)*2+performance*.35,-1,1)});
  }
  return map;
}

function roleDistribution(player, estimate=null) {
  const source=estimate?.distribution??player?.positionEstimate?.distribution;
  const values=source&&typeof source==='object'?Object.fromEntries(['PG','SG','SF','PF','C'].map(position=>[position,Number(source[position]??0)])):null;
  const total=values?Object.values(values).reduce((sum,value)=>sum+(Number.isFinite(value)&&value>0?value:0),0):0;
  if(total>0)return Object.fromEntries(Object.entries(values).map(([position,value])=>[position,Math.max(0,Number(value)||0)/total]));
  const raw=String(player?.positionRaw??'').toUpperCase();
  const exact=raw.split(/[^A-Z]+/).filter(position=>['PG','SG','SF','PF','C'].includes(position));
  const positions=exact.length?exact:[...(raw.includes('G')?['PG','SG']:[]),...(raw.includes('F')?['SF','PF']:[]),...(raw.includes('C')?['C']:[])];
  if(!positions.length&&player?.position==='back')positions.push('PG','SG');
  if(!positions.length&&player?.position==='front')positions.push('SF','PF','C');
  return positions.length?Object.fromEntries(positions.map(position=>[position,1/positions.length])):{};
}

function roleOverlap(left, right) {
  const a=Object.entries(left??{}),b=new Map(Object.entries(right??{}));
  if(!a.length||!b.size)return 0;
  return a.reduce((sum,[position,share])=>sum+Math.min(Number(share)||0,Number(b.get(position))||0),0);
}

function playerMinuteBaseline(player) {
  const current=Number(player?.currentSeasonStats?.averageMinutes??0);
  const recent=Number(player?.currentSeasonStats?.recentAverageMinutes??0);
  if(current>0){
    const recentWeight=recent>0?Math.min(.5,Number(player.currentSeasonStats?.recentGames??0)/6):0;
    return recent>0?current*(1-recentWeight)+recent*recentWeight:current;
  }
  const fallback=Number(player?.historicalStats?.averageMinutes??player?.preseasonStats?.averageMinutes??0);
  return Number.isFinite(fallback)&&fallback>0?fallback:0;
}

function buildReplacementIndex(players, injuries, positionIndex, injuryPlayProfiles = null) {
  const roster=players??[];
  const rosterById=new Map(roster.map(item=>[String(item.id),item]));
  const statuses=collectInjuryStatuses(injuries);
  const roles=new Map();
  const minutesById=new Map();
  const activeByTeam=new Map();
  for(const item of roster){
    const id=String(item.id);
    roles.set(id,roleDistribution(item,positionIndex?.get(id)));
    const mins=playerMinuteBaseline(item);
    minutesById.set(id,mins);
    if(item.active!==false&&mins>0){
      const team=String(item.team??'');
      if(!activeByTeam.has(team))activeByTeam.set(team,[]);
      activeByTeam.get(team).push(item);
    }
  }
  const unavailableByTeam=new Map();
  for(const [id,status] of statuses){
    const key=String(status?.key??'').toLowerCase();
    if(!['out','doubtful','questionable'].includes(key))continue;
    const teammate=rosterById.get(id);
    if(!teammate||teammate.active===false)continue;
    const assess=assessPlayerInjury(status,id,injuryPlayProfiles);
    const absenceShare=assess.absenceShare,minutes=minutesById.get(id)??0,role=roles.get(id);
    if(absenceShare<=0.08||minutes<=0||!role||!Object.keys(role).length)continue;
    const team=String(teammate.team??'');
    if(!unavailableByTeam.has(team))unavailableByTeam.set(team,[]);
    unavailableByTeam.get(team).push({id,minutes:Math.min(40,minutes)*absenceShare,role});
  }
  const teamDistributions=new Map();
  for(const [team,unavailable] of unavailableByTeam){
    const unavailableIds=new Set(unavailable.map(item=>item.id));
    const healthyPool=(activeByTeam.get(team)??[]).filter(item=>!unavailableIds.has(String(item.id)));
    const recipientMinutes=new Map();
    for(const absent of unavailable){
      const pool=healthyPool
        .map(item=>{
          const cid=String(item.id);
          const avail=statuses.has(cid)?assessPlayerInjury(statuses.get(cid),cid,injuryPlayProfiles).chance:1;
          return {item,id:cid,minutes:minutesById.get(cid)??0,overlap:roleOverlap(roles.get(cid),absent.role),availability:avail};
        })
        .filter(item=>item.overlap>=.2&&item.availability>0)
        .sort((a,b)=>b.minutes-a.minutes||a.id.localeCompare(b.id))
        .slice(0,5);
      if(!pool.length)continue;
      const depthShares=[.42,.24,.15,.11,.08].slice(0,pool.length);
      const rawWeights=pool.map((candidate,index)=>candidate.overlap*candidate.availability*depthShares[index]);
      const weightTotal=rawWeights.reduce((sum,value)=>sum+value,0);
      if(weightTotal<=0)continue;
      pool.forEach((candidate,index)=>recipientMinutes.set(candidate.id,(recipientMinutes.get(candidate.id)??0)+absent.minutes*rawWeights[index]/weightTotal));
    }
    teamDistributions.set(team,{unavailableIds,unavailableCount:unavailable.length,recipientMinutes});
  }
  return {teamDistributions,minutesById};
}

function interpolateStarScale(effectiveStars, anchors) {
  const [v0, v1, v2, v3] = anchors;
  if (effectiveStars <= 0) return v0;
  if (effectiveStars <= 1) return v0 + (v1 - v0) * effectiveStars;
  if (effectiveStars <= 2) return v1 + (v2 - v1) * (effectiveStars - 1);
  if (effectiveStars <= 3) return v2 + (v3 - v2) * (effectiveStars - 2);
  return v3;
}

/**
 * 跨位置进攻球权释放（Team Offensive Load Share Redistribution）：
 * 1. 摒弃 28 分硬门槛断崖：用本季真实逐场「得分 + 1.5×助攻」衡量每人进攻创造负荷（剔除纯篮板/盖帽蓝领虚分），
 *    计算其在全队前 8 常规轮换（>=15m）总进攻池中的比重 offShare；凡 offShare > 9% 均按连续平滑斜坡计入球权池。
 * 2. 区分持球主攻与 3D/吃饼终结：承接端按 (得分 + 2×助攻) / BAO5 的自主创造系数加权并约束个人封顶，
 *    让真持球核心接管球权，防止戈贝尔/麦克丹尼尔斯等非持球蓝领被虚抬预计分。
 */
function buildUsageRedistributionIndex(players, injuries, injuryPlayProfiles = null, cutoffDate = null) {
  const result = new Map();
  const roster = players ?? [];
  const statuses = collectInjuryStatuses(injuries);
  if (!statuses.size) return result;
  const logPlayers = loadCurrentSeasonLogsCached();

  const byTeam = new Map();
  for (const p of roster) {
    if (p.active === false) continue;
    const team = String(p.team ?? '');
    if (!team) continue;
    const logged = Number(p.currentSeasonStats?.averageFantasy);
    const baseline = Number.isFinite(logged) && logged > 0 ? logged : statScore(p);
    const mins = playerMinuteBaseline(p);
    if (!Number.isFinite(baseline) || baseline <= 0) continue;

    const id = String(p.id);
    const positionRaw = String(p.positionRaw ?? '').toUpperCase();
    const isGuard = p.position === 'back' || positionRaw.includes('G');

    const rawLogs = Array.isArray(logPlayers?.[id]?.logs) ? logPlayers[id].logs : [];
    const priorLogs = rawLogs.filter(l => Number(l?.minutes ?? l?.min ?? 0) > 0 && (!cutoffDate || String(l?.date ?? '').slice(0, 10) < cutoffDate));
    let offLoad = baseline * (isGuard ? 0.74 : 0.62);
    let creationRatio = isGuard ? 0.86 : 0.68;
    if (priorLogs.length >= 3) {
      let ptsSum = 0, astSum = 0, bao5Sum = 0, valid = 0;
      for (const l of priorLogs) {
        const pts = Number(l.points ?? l.pts);
        const ast = Number(l.assists ?? l.ast);
        const b5 = Number.isFinite(Number(l.bao5 ?? l.fantasy)) ? Number(l.bao5 ?? l.fantasy) : calcBao5Score(l);
        if (Number.isFinite(pts) && Number.isFinite(ast) && Number.isFinite(b5)) {
          ptsSum += pts;
          astSum += ast;
          bao5Sum += b5;
          valid++;
        }
      }
      if (valid >= 3 && bao5Sum > 0) {
        const avgPts = ptsSum / valid;
        const avgAst = astSum / valid;
        const avgB5 = bao5Sum / valid;
        const scaleToBase = clamp(baseline / Math.max(8, avgB5), 0.75, 1.30);
        offLoad = Math.max(3, (avgPts + 1.5 * avgAst) * scaleToBase);
        creationRatio = clamp((avgPts + 2.0 * avgAst) / Math.max(12, avgB5), 0.28, 1.12);
      }
    }

    if (!byTeam.has(team)) byTeam.set(team, []);
    byTeam.get(team).push({
      id,
      name: p.name ?? p.englishName ?? id,
      position: p.position,
      positionRaw,
      isGuard,
      energy: Number(p.energy ?? 0),
      baseline,
      mins,
      offLoad,
      creationRatio,
    });
  }

  const SHARE_FLOOR = 0.09; // 占全队前8轮换进攻池 >9% 起连续平滑释放球权（彻底消除 28 分硬断崖，同时过滤纯蓝领与末席替补噪音）

  for (const [, teamPlayers] of byTeam) {
    const rotationPool = teamPlayers
      .filter(p => p.mins >= 15)
      .sort((a, b) => b.offLoad - a.offLoad)
      .slice(0, 8);
    const teamOffPool = Math.max(75, rotationPool.reduce((sum, p) => sum + p.offLoad, 0));

    for (const p of teamPlayers) {
      p.offShare = p.offLoad / teamOffPool;
      // 连续核心权重（用于计算队内剩余主攻核心集中度）：11% 占比起步，20%+ 视为完整单核
      p.starWeight = p.mins >= 20 ? clamp((p.offShare - 0.11) / 0.09, 0, 1.15) : 0;
    }

    const missingStars = [];
    for (const p of teamPlayers) {
      if (p.mins < 16 || p.offShare <= SHARE_FLOOR) continue;
      const st = statuses.get(p.id);
      if (!st) continue;
      const key = String(st.key ?? '').toLowerCase();
      if (!['out', 'doubtful', 'questionable'].includes(key)) continue;
      const assess = assessPlayerInjury(st, p.id, injuryPlayProfiles);
      if (assess.absenceShare < 0.12) continue;
      // 9% -> 15% 进攻占比之间连续平滑爬坡（0 -> 1），避免任何硬阈值跳变
      const shareRamp = clamp((p.offShare - SHARE_FLOOR) / 0.06, 0, 1);
      const effectiveOffVacated = p.offLoad * shareRamp * assess.absenceShare;
      if (effectiveOffVacated < 1.8) continue;
      // 折算为等价可转移的进攻型 BAO5 产出（纯护筐篮板/盖帽部分留给同位置替补分钟，不跨位置虚加）
      const transferableBao5 = p.offLoad * 1.28 * shareRamp * assess.absenceShare;
      const sharePct = Math.round(p.offShare * 100);
      missingStars.push({
        id: p.id,
        name: p.name,
        key,
        label: assess.habitualQIronman
          ? `${st.label ?? key}·攻占${sharePct}%·预计${Math.round(assess.chance * 100)}%打`
          : `${st.label ?? key}·攻占${sharePct}%`,
        absenceShare: assess.absenceShare,
        offShare: Number(p.offShare.toFixed(3)),
        baseline: p.baseline,
        vacatedOffLoad: effectiveOffVacated,
        vacatedLoad: transferableBao5,
      });
    }
    if (!missingStars.length) continue;

    const totalVacatedOffLoad = missingStars.reduce((sum, s) => sum + s.vacatedOffLoad, 0);
    const totalVacatedLoad = missingStars.reduce((sum, s) => sum + s.vacatedLoad, 0);
    const confirmedOutCount = missingStars.filter(s => s.key === 'out' || s.key === 'doubtful' || s.absenceShare >= 0.65).length;
    const missingIdSet = new Set(missingStars.map(s => s.id));

    const vacatedTeamShare = clamp(totalVacatedOffLoad / teamOffPool, 0, 0.85);
    if (vacatedTeamShare < 0.035) continue;

    // 连续加权计算队内期望在场主攻核心数（无硬门槛跳变）
    const effectiveActiveStars = teamPlayers.reduce((sum, p) => {
      if (p.starWeight <= 0) return sum;
      const st = statuses.get(p.id);
      const avail = st ? assessPlayerInjury(st, p.id, injuryPlayProfiles).chance : 0.97;
      return sum + p.starWeight * avail;
    }, 0);
    const activeStarCount = Number(effectiveActiveStars.toFixed(1));

    const concentrationMult = interpolateStarScale(effectiveActiveStars, [1.28, 1.12, 0.92, 0.68]);
    const archetypeLabel = effectiveActiveStars < 0.6 ? '单核缺阵高集中'
      : effectiveActiveStars < 1.6 ? '单核主攻接管'
      : effectiveActiveStars < 2.5 ? '双核均衡分摊'
      : '多核深度分摊';

    // 承接球权：要求健康出战率 >= 75%、具备稳定轮换（>=19m 且场均 >=16）且按「进攻负荷 × 自主创造系数」分配，压制纯吃饼/3D蓝领虚高
    const recipients = teamPlayers
      .filter(p => {
        if (missingIdSet.has(p.id)) return false;
        const st = statuses.get(p.id);
        const avail = st ? assessPlayerInjury(st, p.id, injuryPlayProfiles).chance : 1;
        return avail >= 0.75 && p.baseline >= 16 && p.mins >= 19 && p.creationRatio >= 0.42;
      })
      .map(p => {
        const handlerBonus = p.isGuard ? 1.10 : 1.0;
        const weight = Math.pow(p.offLoad, 1.28) * Math.pow(p.creationRatio, 1.45) * handlerBonus;
        return { ...p, weight };
      })
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 4);

    if (!recipients.length) continue;
    const totalWeight = recipients.reduce((sum, r) => sum + r.weight, 0);
    if (totalWeight <= 0) continue;

    const effectiveTransferRate = clamp(0.24 * (0.74 + vacatedTeamShare * 1.25) * concentrationMult, 0.11, 0.44);
    const meanAbsenceSeverity = clamp(
      missingStars.reduce((s, x) => s + x.absenceShare * x.offShare, 0) / Math.max(0.05, missingStars.reduce((s, x) => s + x.offShare, 0)),
      0.15,
      1,
    );
    const confirmedCapScale = confirmedOutCount >= 1 ? 1.0 : (0.76 + 0.24 * meanAbsenceSeverity);
    const capStarMult = interpolateStarScale(effectiveActiveStars, [1.12, 1.12, 0.90, 0.68]);
    const baseDynamicCap = clamp(
      (0.045 + vacatedTeamShare * 0.42 * capStarMult) * confirmedCapScale,
      0.035,
      0.24,
    );

    for (const r of recipients) {
      const share = r.weight / totalWeight;
      // 非持球 3D/终结型内线（creationRatio 约 0.45~0.58）封顶自动折减，真持球核心（>=0.80）享完整上限
      const roleCapScale = clamp((r.creationRatio - 0.25) / 0.58, 0.35, 1.05);
      const dynamicCap = Number(clamp(baseDynamicCap * roleCapScale, 0.025, 0.24).toFixed(3));
      const addedPts = totalVacatedLoad * effectiveTransferRate * share * roleCapScale;
      const linearRatio = addedPts / Math.max(18, r.baseline);
      const rawBoost = 0.28 * (1 - Math.exp(-linearRatio / 0.22));
      result.set(r.id, {
        rawBoost,
        dynamicCap,
        share,
        creationRatio: Number(r.creationRatio.toFixed(2)),
        vacatedTeamShare: Number(vacatedTeamShare.toFixed(3)),
        teamCoreLoad: round(teamOffPool),
        activeStarCount,
        archetypeLabel,
        totalVacatedLoad: round(totalVacatedLoad),
        confirmedOutCount,
        missingStars,
      });
    }
  }
  return result;
}

function replacementOpportunity(player, players, injuries, positionIndex, weight, replacementIndex=null) {
  const index=replacementIndex??buildReplacementIndex(players,injuries,positionIndex);
  const playerId=String(player.id),team=String(player.team??'');
  const info=index.teamDistributions.get(team);
  if(!info)return {addedMinutes:0,missingTeammates:0};
  const selfUnavailable=info.unavailableIds.has(playerId);
  const missingTeammates=info.unavailableCount-(selfUnavailable?1:0);
  if(missingTeammates<=0)return {addedMinutes:0,missingTeammates:0};
  const rawAdded=selfUnavailable?0:(info.recipientMinutes.get(playerId)??0);
  const scale=clamp((Number(weight)||.18)/.18,.65,1.35);
  const baseline=index.minutesById.get(playerId)??playerMinuteBaseline(player);
  const addedMinutes=clamp(rawAdded*scale,0,Math.min(8,Math.max(0,40-baseline)));
  return {addedMinutes,missingTeammates};
}

function statScore(p) {
  const current = calcBao5Score(p);
  const existingAverage = Number(p.average);
  return current > 0 ? current : existingAverage;
}

function probability(item) {
  if (item.probability != null) { const n = Number(String(item.probability).replace('%','')); if (Number.isFinite(n)) return clamp(n / 100, 0, 1); }
  return ({ available:.97, probable:.85, questionable:.55, doubtful:.25, out:0 })[String(item.key??'').toLowerCase()] ?? .75;
}

function marketLine(fixture, marketSuffix, preferredMarketId = null) {
  const markets = fixture?.bookmakerOdds?.pinnacle?.markets ?? {};
  const candidates=Object.values(markets).filter(m=>{
    const path=String(m.bookmakerMarketId??'');
    if(!path.endsWith(`/${marketSuffix}`)||path.startsWith('altLine/'))return false;
    if(marketSuffix!=='totals')return true;
    // Pinnacle exposes full-game, team and period totals under the same
    // suffix. The full-game market has period 0 and plain "line/over" IDs;
    // team totals include a home/away prefix and must not be used here.
    const parts=path.split('/');
    return parts.at(-2)==='0'&&Object.values(m.outcomes??{}).some(outcome=>
      Object.values(outcome.players??{}).some(p=>/^\d+(?:\.\d+)?\/(?:over|under)$/.test(String(p.bookmakerOutcomeId??'')))
    );
  });
  const preferred=candidates.find(m=>preferredMarketId&&m.bookmakerMarketId===preferredMarketId);
  const ordered=[...(preferred?[preferred]:[]),...candidates.filter(m=>m!==preferred)];
  for(const market of ordered){
    const entries=Object.values(market.outcomes??{}).flatMap(outcome=>Object.values(outcome.players??{}).map(p=>({p,outcome:outcome.outcomeName??outcome.name??''})));
    const pick=entries.find(x=>x.p?.mainLine&&x.p.active!==false)||entries.find(x=>x.p?.active!==false)||entries[0];
    const raw=pick?.p?.bookmakerOutcomeId?.split('/')?.[0];const line=Number(raw);
    if(raw!=null&&raw!==''&&Number.isFinite(line))return {line,marketId:market.bookmakerMarketId};
  }
  return {line:null,marketId:null};
}

function mainTotal(fixture){
  if(fixture?.source==='playsport')return finiteLine(fixture.international?.total);
  return marketLine(fixture,'totals').line;
}

function finiteLine(value){
  if(value==null||value==='')return null;
  const line=Number(value);
  return Number.isFinite(line)?line:null;
}

function getGameLines(fixture,game){
  if(fixture?.source==='playsport'){
    const market=fixture.international??{};
    const total=finiteLine(market.total);
    const spread=finiteLine(market.spread);
    const favorite=market.spreadFavorite==='home'?game.home:market.spreadFavorite==='away'?game.away:null;
    const spreadFromHome=finiteLine(market.spreadFromHome)??(spread==null?null:(market.spreadFavorite==='home'?-Math.abs(spread):market.spreadFavorite==='away'?Math.abs(spread):null));
    const spreadText=spread==null?null:(Math.abs(spread)===0?'PK':`${favorite??'主队'} -${Math.abs(spread).toFixed(1)}`);
    return {oddsTotal:total,totalMarketId:total==null?null:'playsport:international:totals',spread:spread==null?null:Number(Math.abs(spread).toFixed(1)),spreadFavorite:favorite,spreadFromHome,spreadText,oddsSource:'playsport'};
  }
  const total=marketLine(fixture,'totals');
  const spread=marketLine(fixture,'spreads').line;
  const homeAbbr=fixture?.participant1Abbr;
  const favorite=spread==null?null:(spread<0?homeAbbr:fixture?.participant2Abbr);
  const spreadText=spread==null?null:(Math.abs(spread)===0?'PK':`${favorite??'主队'} -${Math.abs(spread).toFixed(1)}`);
  return {oddsTotal:total.line,totalMarketId:total.marketId,spread:spread==null?null:Number(Math.abs(spread).toFixed(1)),spreadFavorite:favorite,spreadFromHome:spread==null?null:Number(spread),spreadText,oddsSource:fixture?'oddspapi':null};
}

function fixtureMatchesGameDate(fixture, game) {
  const gameMs = Date.parse(game?.utc ?? '');
  const fixtureMs = Date.parse(fixture?.startTime ?? '');
  if (Number.isFinite(gameMs) && Number.isFinite(fixtureMs)) {
    return Math.abs(fixtureMs - gameMs) <= 36 * 3600_000;
  }
  if (fixture?.source === 'playsport' && fixture.scheduleDate && game?.date) {
    return fixture.scheduleDate === game.date;
  }
  return true;
}

function findOdds(fixtures, game) {
  return fixtures.find(f =>
    f.participant1Abbr === game.home
    && f.participant2Abbr === game.away
    && fixtureMatchesGameDate(f, game)
  );
}

function findOddsWithFallback(primary, fallback, game){
  const original = findOdds(primary, game);
  const backup = findOdds(fallback, game);
  const origHasLines = Boolean(original && (marketLine(original,'totals').line!=null || marketLine(original,'spreads').line!=null));
  const backupHasLines = Boolean(backup && (finiteLine(backup.international?.total)!=null || finiteLine(backup.international?.spread)!=null || finiteLine(backup.international?.spreadFromHome)!=null));
  if (origHasLines && backupHasLines) {
    const origUpdated = Date.parse(original.updatedAt ?? '');
    const backupUpdated = Date.parse(backup.updatedAt ?? '');
    if (Number.isFinite(backupUpdated) && (!Number.isFinite(origUpdated) || backupUpdated > origUpdated)) {
      return backup;
    }
  }
  if (origHasLines) return original;
  if (backupHasLines) return backup;
  return backup ?? original ?? null;
}

function parseCsv(text) {
  if (typeof text !== 'string') return [];
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',');
  return lines.slice(1).map(line => Object.fromEntries(line.split(',').map((v,i) => [headers[i], v])));
}

export function optimizeLineup(pool, energyLimit = 150, options = null) {
  const cap=Math.max(0,Math.min(150,Math.floor(Number(energyLimit)||150)));
  const maxPerGame=Number(options?.maxPerGame);
  if(Number.isInteger(maxPerGame)&&maxPerGame>0&&pool.some(p=>p.gameId))return optimizeDiversifiedLineup(pool,cap,maxPerGame);
  const front=pool.filter(p=>p.position==='front'), back=pool.filter(p=>p.position==='back');
  let best=null;
  for(const frontCount of [2,3]){
    const backCount=5-frontCount;
    const dp=Array.from({length:frontCount+1},()=>Array.from({length:backCount+1},()=>Array(cap+1).fill(null)));
    dp[0][0][0]={score:0,players:[]};
    for(const p of pool){
      const isFront=p.position==='front',cost=Number(p.energy);
      for(let f=frontCount;f>=0;f--) for(let b=backCount;b>=0;b--) for(let e=cap-cost;e>=0;e--){
        const prevF=f-(isFront?1:0),prevB=b-(isFront?0:1);
        if(prevF<0||prevB<0)continue;
        const prior=dp[prevF][prevB][e]; if(!prior)continue;
        const next={score:prior.score+Number(p.selectionScore??p.projected),players:[...prior.players,p]};
        if(!dp[f][b][e+cost]||next.score>dp[f][b][e+cost].score)dp[f][b][e+cost]=next;
      }
    }
    for(let e=0;e<=cap;e++){const item=dp[frontCount][backCount][e];if(item&&(!best||item.score>best.selectionExpected))best={players:item.players.sort((a,b)=>b.projected-a.projected),expected:round(item.players.reduce((sum,p)=>sum+p.projected,0)),selectionExpected:round(item.score),energy:e,energyCap:cap,formation:`${frontCount}前${backCount}后`};}
  }
  return best;
}

function optimizeDiversifiedLineup(pool, cap, maxPerGame) {
  const groups=new Map();
  for(const player of pool){
    const key=player.gameId?String(player.gameId):`player:${player.id}`;
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(player);
  }
  let states=new Map([['0|0|0',{front:0,back:0,energy:0,score:0,players:[]}]]);
  for(const group of groups.values()){
    const choices=[{front:0,back:0,energy:0,score:0,players:[]}];
    const usable=group.filter(player=>['front','back'].includes(player.position)&&Number(player.energy)>=0);
    for(let i=0;i<usable.length;i++){
      const first=usable[i],firstEnergy=Number(first.energy);
      if(firstEnergy<=cap)choices.push({front:first.position==='front'?1:0,back:first.position==='back'?1:0,energy:firstEnergy,score:Number(first.selectionScore??first.projected),players:[first]});
      if(maxPerGame<2)continue;
      for(let j=i+1;j<usable.length;j++){
        const second=usable[j],energy=firstEnergy+Number(second.energy);
        if(energy>cap)continue;
        choices.push({front:Number(first.position==='front')+Number(second.position==='front'),back:Number(first.position==='back')+Number(second.position==='back'),energy,score:Number(first.selectionScore??first.projected)+Number(second.selectionScore??second.projected),players:[first,second]});
      }
    }
    const next=new Map();
    for(const state of states.values())for(const choice of choices){
      const front=state.front+choice.front,back=state.back+choice.back,energy=state.energy+choice.energy;
      if(front>3||back>3||front+back>5||energy>cap)continue;
      const score=state.score+choice.score,key=`${front}|${back}|${energy}`,prior=next.get(key);
      if(!prior||score>prior.score)next.set(key,{front,back,energy,score,players:[...state.players,...choice.players]});
    }
    states=next;
  }
  let best=null;
  for(const state of states.values())if(state.players.length===5&&[2,3].includes(state.front)&&(!best||state.score>best.selectionExpected))best={players:[...state.players].sort((a,b)=>b.projected-a.projected),expected:round(state.players.reduce((sum,p)=>sum+Number(p.projected),0)),selectionExpected:round(state.score),energy:state.energy,energyCap:cap,formation:`${state.front}前${state.back}后`};
  return best;
}

const optimize = optimizeLineup;

export function writePicks(dateKey, ids) {
  const target = path.join(RUNTIME_ROOT, 'data', 'bao5', 'bao1', `model-picks-${dateKey}.json`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ ids }, null, 2) + '\n', 'utf8');
  return target;
}

/**
 * 对比「账号当前已提交阵容（用当前最新数据重算预计分）」与「今日模型新选阵容」。
 * 针对 BAO5 每周一调价机制：提前 7 天提交的阵容即使调价后超过 150 能量仍然有效，
 * 只要不动阵就能保留超额身价（锁价红利）。
 *
 * 决策规则：
 * - 未提交（人数不足 5 人） -> submit
 * - 与模型推荐 5 人完全一致 -> same
 * - 已提交阵容 5 人完整且最新预计分 >= 模型今日预计分 -> keep（建议不动）
 * - 模型今日预计分更高，但已提交阵容享锁价红利（实时能量 > 150）且距 DDL > 1 小时 -> defer-price-lock（暂不动，等 DDL 前 1 小时最终比对）
 * - 其余情况（模型分更高且已进入 DDL 前 1 小时 / 无锁价红利 / 原阵容有失效球员） -> replace（建议同步替换）
 */
export function compareSubmittedWithModel(slate, submittedIds = [], candidateLineup = null, { nowMs = Date.now(), preDdlWindowMs = 65 * 60_000, energyCap = 150 } = {}) {
  const lineup = candidateLineup ?? slate?.lineup ?? null;
  const ids = Array.isArray(submittedIds) ? submittedIds.map(String).filter(Boolean) : [];
  const modelPlayers = lineup?.players ?? [];
  const modelIds = modelPlayers.map(p => String(p.id));
  const modelExpected = Number.isFinite(Number(lineup?.expected))
    ? round(Number(lineup.expected))
    : round(modelPlayers.reduce((sum, p) => sum + Number(p.projected || 0), 0));
  const modelEnergy = Number.isFinite(Number(lineup?.energy))
    ? Number(lineup.energy)
    : modelPlayers.reduce((sum, p) => sum + Number(p.energy || 0), 0);
  const lockedAt = Number(slate?.lockedAt);
  const minsToLock = Number.isFinite(lockedAt) ? (lockedAt - nowMs) / 60_000 : null;
  const inPreDdlWindow = minsToLock == null ? true : (minsToLock > 0 && minsToLock <= preDdlWindowMs / 60_000);

  if (ids.length !== 5) {
    return {
      hasSubmitted: false,
      same: false,
      action: 'submit',
      shouldReplace: true,
      priceLockedBonus: false,
      overCap: 0,
      submittedExpected: null,
      submittedEnergy: null,
      modelExpected,
      modelEnergy,
      delta: null,
      incomplete: false,
      missingIds: [],
      warnings: [],
      inPreDdlWindow,
      minsToLock: minsToLock == null ? null : Math.round(minsToLock),
      reason: '账号尚未提交当日阵容，建议直接同步今日推荐',
    };
  }

  const sortedSubmitted = [...ids].sort();
  const sortedModel = [...modelIds].sort();
  const same = sortedModel.length === 5 && sortedSubmitted.every((id, index) => id === sortedModel[index]);

  const playerMap = new Map([...(slate?.players ?? []), ...modelPlayers].map(p => [String(p.id), p]));
  const resolved = ids.map(id => playerMap.get(id) ?? null);
  const missingIds = ids.filter((_, index) => !resolved[index]);
  const incomplete = missingIds.length > 0;
  const knownPlayers = resolved.filter(Boolean);
  const submittedExpected = round(knownPlayers.reduce((sum, p) => sum + Number(p.projected || 0), 0));
  const submittedEnergy = knownPlayers.reduce((sum, p) => sum + Number(p.energy || 0), 0);
  const overCap = Math.max(0, submittedEnergy - energyCap);
  const priceLockedBonus = !incomplete && overCap > 0;
  const delta = round(modelExpected - submittedExpected);

  const warnings = [];
  for (const player of knownPlayers) {
    const name = player.name ?? player.englishName ?? String(player.id);
    if (player.starterConfirmed === false) warnings.push(`${name}（已确认未首发）`);
    else if (player.injury?.hardExclude) warnings.push(`${name}（${player.injury.label ?? '缺阵/高风险'}）`);
    else if (player.noCurrentSeasonMinutes) warnings.push(`${name}（本季零出场）`);
  }
  if (incomplete) warnings.push(`有 ${missingIds.length} 名已提交球员不在当日赛程候选池`);

  const base = {
    hasSubmitted: true,
    same,
    priceLockedBonus,
    overCap,
    submittedIds: ids,
    submittedNames: ids.map((id, index) => resolved[index]?.name ?? resolved[index]?.englishName ?? `球员 ${id}`),
    submittedExpected,
    submittedEnergy,
    modelExpected,
    modelEnergy,
    delta,
    incomplete,
    missingIds,
    warnings,
    inPreDdlWindow,
    minsToLock: minsToLock == null ? null : Math.round(minsToLock),
  };

  if (same) {
    return {
      ...base,
      action: 'same',
      shouldReplace: false,
      reason: '账号当前已提交阵容与今日模型推荐完全一致，无需重复提交',
    };
  }

  if (!incomplete && modelExpected <= submittedExpected) {
    const gap = round(submittedExpected - modelExpected);
    const lockNote = priceLockedBonus ? `，且原阵容实时能量 ${submittedEnergy}/${energyCap}（享 +${overCap} 锁价红利）` : '';
    return {
      ...base,
      action: 'keep',
      shouldReplace: false,
      reason: `已提交阵容最新预计 ${submittedExpected} 分 ≥ 今日模型 ${modelExpected} 分（高出 ${gap} 分）${lockNote}，建议保留不动`,
    };
  }

  if (!incomplete && priceLockedBonus && !inPreDdlWindow && minsToLock != null && minsToLock > preDdlWindowMs / 60_000) {
    return {
      ...base,
      action: 'defer-price-lock',
      shouldReplace: false,
      reason: `今日模型 ${modelExpected} 分暂高于已提交阵容 ${submittedExpected} 分（+${delta} 分），但原阵容享 +${overCap} 锁价红利（${submittedEnergy}/${energyCap}）；距 DDL 仍有 ${Math.round(minsToLock)} 分钟，暂保留至 DDL 前 1 小时自动做最终比对`,
    };
  }

  const lockNote = priceLockedBonus ? `（即使原阵容享 +${overCap} 锁价红利 ${submittedEnergy}/${energyCap}）` : '';
  const incompleteNote = incomplete ? `（原阵容有 ${missingIds.length} 人不在当日候选池）` : '';
  return {
    ...base,
    action: 'replace',
    shouldReplace: true,
    reason: `今日模型最新预计 ${modelExpected} 分高于已提交阵容 ${submittedExpected} 分（+${delta} 分）${lockNote}${incompleteNote}，建议同步替换到每日一阵`,
  };
}

export { ROOT };
