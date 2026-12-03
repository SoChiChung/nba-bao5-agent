import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentNBASeasonLabel, isPreseasonGame } from './preseason-stats.mjs';
import { matchupSignal } from '../data/history-player/matchup.mjs';
import { buildAdvancedContextForSlate } from './advanced-context.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Vercel bundles the project under /var/task, which is read-only at runtime.
// Keep mutable runtime state in /tmp there; local runs continue using the repo.
export const RUNTIME_ROOT = process.env.VERCEL ? path.join('/tmp', 'nba-agent') : ROOT;
const readJson = p => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const quantile = (values,q) => {
  const sorted=[...values].sort((a,b)=>a-b);
  return sorted.length?sorted[Math.max(0,Math.min(sorted.length-1,Math.floor((sorted.length-1)*q)))]:0;
};
const round = x => Math.round((x + Number.EPSILON) * 10) / 10;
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

function injuryForPlayer(injuries, playerId) {
  const id=String(playerId);
  return injuries?.statuses?.[id] ?? injuries?.restricted?.find(item=>String(item.id)===id) ?? null;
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

export const POSITION_MATCHUP_EXPERIMENT = Object.freeze({
  id:'position-matchup-c-pf-2026-11',
  startDate:'2026-11-17',
  endDate:'2026-11-23',
  reviewDate:'2026-11-24',
  positions:['C','PF'],
  multiplier:2,
});

const HIGH_ENERGY_QUANTILE=0.75;
const STABLE_RECENT_CV_MAX=0.20;
const STABLE_RECENT_FLOOR_MARGIN=0.02;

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
        actual=Number.isFinite(Number(log.bao5))?Number(log.bao5)
          :stats.points+1.2*stats.rebounds+1.5*stats.assists+3*stats.steals+3*stats.blocks-stats.turnovers;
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

/**
 * 核心队友回归球权稀释索引（On/Off 校准）：
 * 当同队高产核心（本季出场 >= 5 场且场均 BAO5 >= 38）在球员近 6 场比赛中曾缺阵、
 * 且本场预计健康出战时，按本季真实「无核心 vs 有核心」分差温和回调近 6 场虚高部分（封顶 -10%）。
 */
function buildStarReturnIndex(players, injuries, siteInjuries) {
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
        bao5: Number.isFinite(Number(l.bao5))
          ? Number(l.bao5)
          : Number(l.points ?? 0) + 1.2 * Number(l.rebounds ?? 0) + 1.5 * Number(l.assists ?? 0) + 3 * Number(l.steals ?? 0) + 3 * Number(l.blocks ?? 0) - Number(l.turnovers ?? 0),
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
    if (injuryHardExclude(injury)) continue;
    if (!starsByTeam.has(p.team)) starsByTeam.set(p.team, []);
    starsByTeam.get(p.team).push(p);
  }

  for (const p of parsed) {
    const teamStars = (starsByTeam.get(p.team) ?? []).filter(s => s.id !== p.id);
    if (!teamStars.length || p.logs.length < 6) continue;
    const last6 = p.logs.slice(-6);
    const last6Avg = last6.reduce((s, l) => s + l.bao5, 0) / last6.length;
    let best = null;
    for (const star of teamStars) {
      const missedInLast6 = last6.filter(l => !star.dates.has(l.date)).length;
      if (missedInLast6 < 1) continue;
      const withStar = p.logs.filter(l => star.dates.has(l.date)).map(l => l.bao5);
      const withoutStar = p.logs.filter(l => !star.dates.has(l.date)).map(l => l.bao5);
      if (withStar.length < 3 || withoutStar.length < 1) continue;
      const avgWith = withStar.reduce((s, v) => s + v, 0) / withStar.length;
      const avgWithout = withoutStar.reduce((s, v) => s + v, 0) / withoutStar.length;
      if (!(avgWithout > avgWith && avgWith > 10)) continue;
      const inflation = (missedInLast6 / 6) * (avgWithout - avgWith) / Math.max(15, last6Avg);
      if (inflation < 0.02) continue;
      if (!best || inflation > best.inflation) {
        best = {
          factor: Number(clamp(1 - inflation * 0.65, 0.90, 1).toFixed(3)),
          inflation: Number(inflation.toFixed(3)),
          starId: star.id,
          starName: star.name,
          missedInLast6,
          avgWith: round(avgWith),
          avgWithout: round(avgWithout),
        };
      }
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
  const replacementIndex=buildReplacementIndex(players,injuries,playerPositionIndex);
  const usageRedistributionIndex=buildUsageRedistributionIndex(players,injuries);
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
    const starReturnIndex=preseason?null:buildStarReturnIndex(players,injuries,siteInjuries);
    const advancedContextIndex=preseason?null:buildAdvancedContextForSlate({dateKey,players,injuries,siteInjuries,scoredGames});
    const slatePlayers=players.filter(p=>p.active!==false&&teams.has(p.team));
    const highEnergyThreshold=quantile(slatePlayers.map(p=>Number(p.energy)).filter(value=>Number.isFinite(value)&&value>0),HIGH_ENERGY_QUANTILE);
    const candidates = slatePlayers.map(p =>
      scorePlayer(p, { dateKey, dayGames, gameOdds, injuries, siteInjuries, defenseRows, defenseIndex, positionEstimate:playerPositionIndex.get(String(p.id))??null, positionIndex:playerPositionIndex, replacementIndex, usageRedistributionIndex, starReturnIndex, advancedContextIndex, playersById, popularityIndex, calibrationFactor:calibrationForPhase(preseason?'preseason':'regular'), preseason, priorTeamGameDate:priorGameByTeam.get(p.team)??null, weights, players, lineupFeedback, positionBaselines, highEnergyThreshold })
    );
    // Compare <=20-energy players with this slate's own low-energy pool. This
    // bounded adjustment affects lineup choices, not displayed projections.
    const lowEnergyValues=candidates.filter(p=>Number(p.energy)>0&&Number(p.energy)<=20&&p.projected>0).map(p=>p.projected/Number(p.energy)).sort((a,b)=>a-b);
    const valueBenchmark=lowEnergyValues.length?lowEnergyValues[Math.floor(lowEnergyValues.length/2)]:0;
    for(const p of candidates){
      const energy=Number(p.energy),efficiency=energy>0?p.projected/energy:0;
      p.valueBoost=energy>0&&energy<=20&&valueBenchmark>0?clamp((efficiency/valueBenchmark-1)*0.06,0,0.08):0;
      p.selectionScore=round(p.projected*(1+p.valueBoost));
      if(p.valueBoost>0)p.reasons.push(`低能量性价比修正：能量 ${energy}，预计分/能量 ${round(efficiency)}，高于当日 20 能量以内候选中位数 ${round(valueBenchmark)}；选阵评分 +${round(p.valueBoost*100)}%（封顶 8%，预计分不变）`);
    }
    // Keep unknown-baseline players visible for diagnosis, but do not let their
    // zero score win a lineup slot through energy/tie-break behavior.
    const eligible = candidates.filter(p => !p.injury?.hardExclude && !p.noCurrentSeasonMinutes && p.baseScore > 0);
    let diversification = dayGames.length >= 8
      ? { enabled:true, slateGames:dayGames.length, maxPerGame:2 }
      : { enabled:false, slateGames:dayGames.length, maxPerGame:null };
    const diversifiedLineup=diversification.enabled?optimize(eligible,150,{maxPerGame:diversification.maxPerGame}):null;
    const lineup=diversifiedLineup??optimize(eligible);
    if(diversification.enabled&&!diversifiedLineup)diversification={enabled:false,slateGames:dayGames.length,maxPerGame:null,fallbackReason:'候选不足以组成分散阵容'};
    const efficientLineup = preseason ? optimize(eligible, 0.9) : null;
    const startMs = Math.min(...dayGames.map(g => new Date(g.utc).getTime()));
    return {
      dateKey, games: scoredGames, candidates: candidates.length, phase:preseason?'Preseason':'Regular Season', diversification,
      positionMatchupExperiment:{...POSITION_MATCHUP_EXPERIMENT,active:dateKey>=POSITION_MATCHUP_EXPERIMENT.startDate&&dateKey<=POSITION_MATCHUP_EXPERIMENT.endDate},
      stabilityGuardrail:{energyQuantile:HIGH_ENERGY_QUANTILE,energyThreshold:highEnergyThreshold,cvMax:STABLE_RECENT_CV_MAX,floorMargin:STABLE_RECENT_FLOOR_MARGIN},
      players: [...candidates].sort((a,b)=>b.projected-a.projected),
      injuryMeta: { date: injuries.serverDate??injuries.date, available: siteInjuries, note: siteInjuries ? '健康状态采用每日一阵网站伤病报告' : '没有可用的每日一阵伤病报告；未应用伤病限制' },
      oddsMeta: gameOdds.length ? { updatedAt: gameOdds[0].updatedAt, count: gameOdds.length } : null,
      lineup, efficientLineup, startMs, lockedAt: startMs - 15 * 60_000,
    };
  });
  return { slates, mode, modeLabel:weights.label, weights, modes:MODEL_MODES, positionMatchupExperiment:POSITION_MATCHUP_EXPERIMENT };
}

function scorePlayer(p, { dateKey, dayGames, gameOdds, injuries, siteInjuries, defenseRows, defenseIndex, positionEstimate, positionIndex, replacementIndex, usageRedistributionIndex=null, starReturnIndex=null, advancedContextIndex=null, playersById, popularityIndex, calibrationFactor, preseason, priorTeamGameDate, weights, players, lineupFeedback, positionBaselines, highEnergyThreshold }) {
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
  const primaryPosition=mainPosition(positionEstimate,p);
  const matchupExperimentActive=dateKey>=POSITION_MATCHUP_EXPERIMENT.startDate&&dateKey<=POSITION_MATCHUP_EXPERIMENT.endDate&&POSITION_MATCHUP_EXPERIMENT.positions.includes(primaryPosition);
  const matchupBaseWeight=Math.max(0,Number(weights.matchup)||0);
  const matchupWeight=matchupBaseWeight*(matchupExperimentActive?POSITION_MATCHUP_EXPERIMENT.multiplier:1);
  const matchupBaseFactor=matchup.teams?clamp(1+matchup.signal*matchupBaseWeight,1-matchupBaseWeight,1+matchupBaseWeight):1;
  const matchupFactor=matchup.teams?clamp(1+matchup.signal*matchupWeight,1-matchupWeight,1+matchupWeight):1;
  const matchupPositionLabel=Object.entries(matchup.positionWeights??{}).map(([position,share])=>`${position} ${Math.round(Number(share)*100)}%`).join('/');
  const odds = gameOdds.find(x => x.participant1Abbr === p.team || x.participant2Abbr === p.team);
  const totalLine = mainTotal(odds);
  const totalFactor = totalLine ? clamp(1 + (totalLine - 220) / 220 * weights.odds*2, 1-weights.odds, 1+weights.odds) : 1;
  const injury = siteInjuries ? injuryForPlayer(injuries,p.id) : null;
  if(injury){const injuredPlayer=playersById?playersById.get(String(p.id)):(players??[]).find(x=>String(x.id)===String(p.id));injury.team??=injuredPlayer?.team;injury.position??=injuredPlayer?.positionRaw;}
  const reportedChance = injury ? probability(injury) : 0.97;
  const chance = reportedChance;
  const injuryFactor=injury?Math.max(0,1-(1-chance)*weights.injury):1;
  const historyMatchup=opponent?matchupSignal(p.name??p.nameCn,TEAM_CN[opponent],{nameEn:p.englishName,bao5Id:p.id,playerTeamCn:TEAM_CN[p.team]}):{available:false,reason:'无法识别对手球队'};
  // Convert the bounded relative-strength percentage to the same point scale
  // as the baseline before blending it with the other signals.
  const historySignal=historyMatchup.available?statBase*(1+historyMatchup.signal):null;
  const crowdPick=popularityIndex?(popularityIndex.get(String(p.id))??{selections:0,averagePoints:0,signal:0}):playerPopularity(p.id,lineupFeedback);
  const preseasonStats=p.preseasonStats;
  const hasCurrentSeasonSample=currentStatBase>0||Number(p.gamesPlayed??0)>0||hasCurrentSeasonLog;
  const loggedRecentAverage=currentSeasonStats?.recentAverageFantasy;
  const rawRecentSignal=hasCurrentSeasonLog&&loggedRecentAverage!=null&&Number.isFinite(Number(loggedRecentAverage))?Number(loggedRecentAverage):hasCurrentSeasonSample?(p.recentAverage!=null&&Number.isFinite(Number(p.recentAverage))?Number(p.recentAverage):null):hasPreseasonSample?(
    preseasonStats.recentAverageFantasy != null && Number.isFinite(Number(preseasonStats.recentAverageFantasy))
      ? 0.65*Number(preseasonStats.recentAverageFantasy)+0.35*Number(preseasonStats.averageFantasy)
      : Number(preseasonStats.averageFantasy)
  ):(p.recentAverage!=null&&Number.isFinite(Number(p.recentAverage))?Number(p.recentAverage):null);
  const advCtx=!preseason?(advancedContextIndex?.get(String(p.id))??null):null;
  const starReturn=hasCurrentSeasonLog&&!preseason?(starReturnIndex?.get(String(p.id))??null):null;
  const starReturnFactor=advCtx?.recentDilutionFactor!=null&&advCtx.recentDilutionFactor<1?advCtx.recentDilutionFactor:(starReturn?.factor??1);
  const recentSignal=rawRecentSignal==null?null:rawRecentSignal*starReturnFactor;
  const preseasonGames=Number(preseasonStats?.games??0);
  // Use the selected mode's recent weight for every player. The front-five
  // preset carries its validated 45% setting explicitly in MODEL_MODES.
  const recentWeight=hasCurrentSeasonLog?Math.max(0,Number(weights.recent)||0):hasCurrentSeasonSample?Math.max(0,Number(weights.recent)||0):hasPreseasonSample?(useRookiePrior?Math.min(0.5,0.35+0.03*Math.max(0,Math.min(5,preseasonGames-1))):Math.max(0,Number(weights.recent)||0)*Math.min(1,preseasonGames/2)):Math.max(0,Number(weights.recent)||0);
  const activeSignals=[{value:recentSignal,weight:recentWeight,kind:'recent'},{value:historySignal,weight:weights.history,kind:'history'}].filter(s=>s.value!=null);
  const baselineWeight=Math.max(0,1-activeSignals.reduce((sum,s)=>sum+s.weight,0));
  const personalized=statBase*baselineWeight+activeSignals.reduce((sum,s)=>sum+s.value*s.weight,0);
  const popularityFactor=1+crowdPick.signal*weights.crowd;
  const currentSeasonMinutes=Number(currentSeasonStats?.recentAverageMinutes??currentSeasonStats?.averageMinutes??0);
  const opportunity=siteInjuries?replacementOpportunity(p,players,injuries,positionIndex,weights.replacement,replacementIndex):{addedMinutes:0,missingTeammates:0};
  const projectedMinutes=currentSeasonMinutes>0?Math.min(40,currentSeasonMinutes+opportunity.addedMinutes):0;
  const minutesFactor=currentSeasonMinutes>0?clamp(1+(projectedMinutes/currentSeasonMinutes-1)*0.65,1,1.18):1;
  const replacementBoost=minutesFactor;
  const energy=Number(p.energy);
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
  const lineupContextFactor=Number(((1+extraTakeoverBoost)*(advCtx?.comboSynergyFactor??1)).toFixed(3));
  const gameScriptFactor=advCtx?.gameScriptFactor??1;
  const projectionTailFactor=totalFactor*injuryFactor*minutesFactor*usageFactor*lineupContextFactor*gameScriptFactor*popularityFactor*rotationFactor*b2bFactor*(preseason?0.84:1)*(noCurrentSeasonMinutes?0:1);
  const rawControlProjected=personalized*matchupBaseFactor*projectionTailFactor;
  const rawProjected=personalized*matchupFactor*projectionTailFactor;
  const recentCv=Number(currentSeasonStats?.recentCoefficientOfVariation);
  const stableHighEnergy=hasCurrentSeasonLog&&Number(currentSeasonStats?.recentGames)>=6&&Number(highEnergyThreshold)>0&&energy>=Number(highEnergyThreshold)&&Number.isFinite(recentCv)&&recentCv<=STABLE_RECENT_CV_MAX&&!preseason&&!injuryHardExclude(injury)&&chance>=0.75;
  // 方案 A：关闭单边向上截断保护（此前 44 条触发样本 Bias 达 -8.40），避免人为虚抬预测分
  const stabilityFloor=null;
  const controlProjected=rawControlProjected;
  const projected=rawProjected;
  const stabilityFloorApplied=false;
  const statForecast=projectStatForecast({currentSeasonStats,statBase,baselineWeight,activeSignals,personalized,projected:round(projected)});
  const upsideBoost=0;
  const selectionScore=projected;
  const reasons = [
`球员基准 ${round(statBase)} 分（${baselineSource}）；${hasPreseasonSample?`季前赛 ${preseasonStats.games} 场场均 ${round(preseasonStats.averageFantasy)} 分${preseasonStats.recentAverageFantasy!=null?`，最近 3 场均值 ${round(preseasonStats.recentAverageFantasy)} 分`:''}${preseasonStats.averageMinutes!=null?`、场均 ${round(preseasonStats.averageMinutes)} 分钟`:''}${preseasonStats.source?`（${preseasonStats.source}）`:''}${useRookiePrior?'，无常规赛记录，季前赛高权重参考':hasCurrentSeasonSample?'，本季样本优先':'，本季尚无数据，近期表现加权参考'}，近期权重 ${Math.round(recentWeight*100)}%`:recentSignal==null?'BAO5 未提供近期逐场样本，近期权重暂回落到场均':`近期状态 ${round(recentSignal)} 分，权重 ${Math.round(recentWeight*100)}%`}；${historyMatchup.available?`历史对阵 ${Math.round(historyMatchup.signal*100)}%，${historyMatchup.games} 场有效样本，${historyMatchup.detail}；按 ${Math.round(weights.history*100)}% 权重参与`:`历史对阵数据暂不可用（${historyMatchup.reason}），按中性值处理`}`,
    matchup.teams ? `${opponent} 对 ${matchupPositionLabel||matchup.positions.join('/')} 的 PTS 防守位次 ${round(matchup.rank)}（按球员位置分钟占比加权，${round((matchup.teams+1)/2)} 为中性）按 ${Math.round(matchupWeight*100)}% 权重调整${matchupExperimentActive?`；一周试验权重 ${Math.round(matchupBaseWeight*100)}%→${Math.round(matchupWeight*100)}%，未加倍对照 ${round(controlProjected)} 分`:''}` : '对位样本未匹配，按中性值处理',
    hasCurrentSeasonLog?`本赛季 ${currentSeasonStats.season} 已有 ${currentSeasonStats.games} 场日志；最近 ${currentSeasonStats.recentGames} 场均分 ${round(currentSeasonStats.recentAverageFantasy)}、样本标准差 ${Number.isFinite(Number(currentSeasonStats.recentStdDevFantasy))?round(currentSeasonStats.recentStdDevFantasy):'—'}、CV ${Number.isFinite(recentCv)?`${Math.round(recentCv*100)}%`:'—'}、均分钟 ${round(currentSeasonStats.recentAverageMinutes)}，近期权重 ${Math.round(recentWeight*100)}%`:noCurrentSeasonMinutes?`球队已于 ${priorTeamGameDate} 打过本赛季比赛，但球员本赛季累计出场仍为 0；上赛季均分不再用于推荐，待出现本赛季上场记录后恢复`:'本赛季还没有可用的近期逐场日志',
    stableHighEnergy?`高能量低波动观察：能量门槛 ${round(highEnergyThreshold)}、近六场 CV ${Math.round(recentCv*100)}%（方案 A 已关闭单边 +2% 上提下限）`:'未触发高能量低波动保护（未达能量前 25%、近六场不足或 CV 高于 20%）',
    lowMinutesRatio>0?`近期上场时间偏少（约 ${round(currentSeasonMinutes)} 分钟/场，低于 16 分钟门槛，${currentSeasonStats.recentGames??currentSeasonStats.games} 场样本），预计分按轮换风险下调 ${Math.round(lowMinutesRatio*100)}%`:'近期上场时间未触发轮换风险下调',
    isBackToBack?(advCtx?.alphaOutTakeover?`球队背靠背作战（前一日 ${priorTeamGameDate} 已赛），但因同队头号核心轮休缺阵、本人承担主攻球权，豁免常规背靠背折损`:`球队背靠背作战（前一日 ${priorTeamGameDate} 已赛）${advCtx?.b2bNote?`（${advCtx.b2bNote}）`:''}，应用背靠背系数 ${Math.round(b2bFactor*100)}%`):'非背靠背比赛，无体能折损',
    advCtx?.lineupNote?`${advCtx.lineupNote}${extraTakeoverBoost>0?`；扣除分钟增幅后额外计入球权接管趋势 +${Math.round(extraTakeoverBoost*100)}%`:''}`:(starReturn?`核心队友回归球权回调：${starReturn.starName}本场健康出战，近 6 场含 ${starReturn.missedInLast6} 场其缺阵样本（无核心均分 ${starReturn.avgWithout} vs 同场均分 ${starReturn.avgWith}），近期状态折算 ${Math.round((starReturnFactor-1)*100)}%`:'首发组合与核心在场状态正常，无异常小样本偏移'),
    advCtx?.gameScriptNote??'盘口让分与历史胜负分距未触发额外偏移',
    totalLine ? `盘口总分 ${totalLine}，仅作小幅比赛环境修正` : '没有可用总分盘口',
    injury ? `BAO5 网站伤病状态：${injury.label ?? injury.key}；${injuryHardExclude(injury)?'健康风险过高，禁止入选阵容':`折算出场概率约 ${Math.round(chance*100)}%`}` : siteInjuries ? 'BAO5 网站报告未限制该球员，按可出战处理' : '没有近期 BAO5 网站伤病报告，按默认可出战概率处理',
    opportunity.addedMinutes>0?`队友缺阵预计释放 ${round(opportunity.addedMinutes)} 分钟，本人预计上场 ${round(projectedMinutes)} 分钟，按边际递减弹性(0.65)修正 +${Math.round((minutesFactor-1)*100)}%（最多 +18%）`:'没有同队缺阵球员释放出可分配的相近位置分钟',
    netUsageBoost>0.004?`跨位置核心球权释放（${usageInfo.archetypeLabel} · 剩余${usageInfo.activeStarCount}核）：同队 ${usageInfo.missingStars.map(s=>`${s.name}(${s.label})`).join('、')} 释出全队主力 ${Math.round(usageInfo.vacatedTeamShare*100)}% 产出，本人承接约 ${Math.round(usageInfo.share*100)}% 份额，球权红利 +${Math.round(netUsageBoost*100)}%（已扣除分钟与接管重叠）`:'未触发同队高产核心跨位置球权释放',
    `球员分预测直接使用逐球员统计与角色分钟，不套用个人阵容总分校准；当前阵容校准参考值 ${Number(calibrationFactor).toFixed(3)}`,
    crowdPick.selections?`总榜前五历史选人偏好：${crowdPick.selections} 次入选，平均贡献 ${crowdPick.averagePoints} 分；轻量修正 ${Math.round(crowdPick.signal*weights.crowd*100)}%`:'暂无已揭晓前五阵容样本，不应用选人偏好修正',
    '低能量性价比修正按当日候选池计算；预计得分仍独立展示',
    preseason?'季前赛预计出场时间不稳定，统一预留 16% 轮换风险折扣':'常规赛不应用季前赛轮换折扣',
  ];
  const gameId=opponentGame?String(opponentGame.gameId??opponentGame.id??`${opponentGame.date}:${opponentGame.home}:${opponentGame.away}`):null;
  const scoreComponents={
    observedCurrentAverage:round(observedCurrentAverage),currentSampleCount,shrinkPrior:round(shrinkPrior),priorStrength,
    recentSignal:recentSignal==null?null:round(recentSignal),recentWeight,
    historySignal:historySignal==null?null:round(historySignal),historyWeight:weights.history,
    matchupFactor:Number(matchupFactor.toFixed(3)),matchupBaseFactor:Number(matchupBaseFactor.toFixed(3)),matchupWeight,matchupBaseWeight,matchupPositions:matchup.positions,matchupPositionWeights:matchup.positionWeights??{},matchupPositionSource:matchup.positionSource??null,matchupPositionBasis:matchup.positionBasis??null,matchupPrimaryPosition:matchup.primaryPosition??null,matchupPositionConfidence:matchup.positionConfidence??null,matchupRank:matchup.rank==null?null:Number(matchup.rank.toFixed(2)),matchupSignal:Number(matchup.signal.toFixed(3)),positionMatchupExperiment:matchupExperimentActive?{id:POSITION_MATCHUP_EXPERIMENT.id,startDate:POSITION_MATCHUP_EXPERIMENT.startDate,endDate:POSITION_MATCHUP_EXPERIMENT.endDate,reviewDate:POSITION_MATCHUP_EXPERIMENT.reviewDate,position:primaryPosition,multiplier:POSITION_MATCHUP_EXPERIMENT.multiplier,controlProjected:round(controlProjected)}:null,totalFactor:round(totalFactor),injuryFactor:round(injuryFactor),
    recentStdDevFantasy:Number.isFinite(Number(currentSeasonStats?.recentStdDevFantasy))?round(currentSeasonStats.recentStdDevFantasy):null,recentCoefficientOfVariation:Number.isFinite(recentCv)?Number(recentCv.toFixed(3)):null,highEnergyThreshold:round(highEnergyThreshold),stabilityFloor:stabilityFloor==null?null:round(stabilityFloor),stabilityFloorMargin:stableHighEnergy?STABLE_RECENT_FLOOR_MARGIN:null,stabilityFloorApplied,
    replacementBoost:round(replacementBoost),opportunityMinutes:round(opportunity.addedMinutes),projectedMinutes:projectedMinutes>0?round(projectedMinutes):null,missingTeammates:opportunity.missingTeammates,
    minutesFactor:round(minutesFactor),usageFactor,vacatedStars:usageInfo?.missingStars?.map(s=>`${s.name}(${s.key})`)??[],lineupContextFactor,gameScriptFactor,popularityFactor:round(popularityFactor),rotationFactor:round(rotationFactor),isBackToBack,b2bFactor,starReturnFactor,starReturn,advancedContext:advCtx?{sampleGames:advCtx.sampleGames,overallBao5Avg:advCtx.overallBao5Avg,lineupTakeoverBoost:advCtx.lineupTakeoverBoost,comboSynergyFactor:advCtx.comboSynergyFactor,alphaOutTakeover:advCtx.alphaOutTakeover,spreadToday:advCtx.spreadToday}:null,
    calibrationFactor:1,lineupCalibrationReference:Number(calibrationFactor.toFixed(3)),phaseFactor:preseason?0.84:1,
  };
  return { ...p, positionEstimate:positionEstimate??null, gameId, opponent, baseScore:round(statBase), baselineSource, regularBaselineAvailable:hasRegularBaseline, noCurrentSeasonMinutes, rotationFactor:round(rotationFactor), projectedMinutes:projectedMinutes>0?round(projectedMinutes):null, opportunityMinutes:round(opportunity.addedMinutes), scoreComponents, statForecast, rawProjected:round(rawProjected), rawControlProjected:round(rawControlProjected), projected:round(projected), controlProjected:round(controlProjected), selectionScore:round(selectionScore), upsideBoost:round(upsideBoost), value:round(projected / Math.max(1, Number(p.energy))), chance:round(chance), matchupFactor:round(matchupFactor), totalLine, crowdPick, historyMatchupAvailable:historyMatchup.available, historyMatchupReason:historyMatchup.reason??null, injury: injury ? { label:injury.label ?? injury.key, detail:injury.detail, source:injury.source, hardExclude:injuryHardExclude(injury) } : null, healthLabel:injury?.label ?? '无伤病报告', reasons };
}

function mainPosition(positionEstimate,player){
  const valid=['PG','SG','SF','PF','C'];
  const primary=String(positionEstimate?.primary??'').toUpperCase();
  if(valid.includes(primary))return primary;
  const distribution=positionEstimate?.distribution;
  if(distribution&&typeof distribution==='object'){
    const best=Object.entries(distribution).filter(([position,value])=>valid.includes(position)&&Number(value)>0).sort((a,b)=>Number(b[1])-Number(a[1]))[0]?.[0];
    if(best)return best;
  }
  const raw=String(player?.positionRaw??'').toUpperCase();
  return raw.split(/[^A-Z]+/).find(position=>valid.includes(position))??null;
}

// Decompose the existing total projection into a stat line for later loss analysis;
// this diagnostic mix is aligned to the total and does not change that total.
const FORECAST_STAT_KEYS=['points','rebounds','assists','steals','blocks','turnovers'];
function statFantasyScore(stats){return Number(stats.points??0)+1.2*Number(stats.rebounds??0)+1.5*Number(stats.assists??0)+3*Number(stats.steals??0)+3*Number(stats.blocks??0)-Number(stats.turnovers??0);}
function normalizeStatVector(stats,target){
  if(!stats||!FORECAST_STAT_KEYS.some(key=>stats[key]!=null)||!Number.isFinite(Number(target)))return null;
  const vector=Object.fromEntries(FORECAST_STAT_KEYS.map(key=>[key,Number(stats[key]??0)]));
  if(FORECAST_STAT_KEYS.some(key=>!Number.isFinite(vector[key])))return null;
  const total=statFantasyScore(vector);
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
  const blendedTotal=statFantasyScore(blended);
  if(!Number.isFinite(blendedTotal)||blendedTotal<=0)return null;
  const correction=Number(personalized)/blendedTotal;
  const finalFactor=Number(personalized)>0?Number(projected)/Number(personalized):0;
  const forecast=Object.fromEntries(FORECAST_STAT_KEYS.map(key=>[key,Number((blended[key]*correction*finalFactor).toFixed(4))]));
  return {...forecast,weightedFantasyScore:round(statFantasyScore(forecast)),basis:'stat-mix-aligned-to-model-total'};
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
      predicted:projected,controlPredicted:Number(prediction?.controlProjected??projected),rawPredicted:Number.isFinite(Number(prediction?.rawProjected))?Number(prediction.rawProjected):projected,controlRawPredicted:Number.isFinite(Number(prediction?.rawControlProjected))?Number(prediction.rawControlProjected):Number(prediction?.controlProjected??projected),positionMatchupExperiment:prediction?.scoreComponents?.positionMatchupExperiment??null,baseScore:Number(prediction?.baseScore??0),selectionScore:Number(prediction?.selectionScore??projected),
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

function playerPopularity(playerId, feedback) {
  const item=(feedback?.preferences??[]).find(x=>String(x.playerId)===String(playerId));
  if(!item)return {selections:0,averagePoints:0,signal:0};
  const baseline=feedback.preferences.reduce((sum,x)=>sum+Number(x.averagePoints??0),0)/Math.max(1,feedback.preferences.length);
  const performance=baseline>0?clamp((Number(item.averagePoints)-baseline)/baseline,-1,1):0;
  return {selections:item.selections,averagePoints:item.averagePoints,signal:clamp((Number(item.selectionRate??0)-.2)*2+performance*.35,-1,1)};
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

function buildReplacementIndex(players, injuries, positionIndex) {
  const roster=players??[];
  const rosterById=new Map(roster.map(item=>[String(item.id),item]));
  const statuses=new Map(Object.entries(injuries?.statuses??{}).map(([id,status])=>[String(id),status]));
  for(const status of injuries?.restricted??[])if(status?.id!=null&&!statuses.has(String(status.id)))statuses.set(String(status.id),status);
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
    const absenceShare=1-probability(status),minutes=minutesById.get(id)??0,role=roles.get(id);
    if(absenceShare<=0||minutes<=0||!role||!Object.keys(role).length)continue;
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
        .map(item=>({item,id:String(item.id),minutes:minutesById.get(String(item.id))??0,overlap:roleOverlap(roles.get(String(item.id)),absent.role),availability:statuses.has(String(item.id))?probability(statuses.get(String(item.id))):1}))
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

/**
 * 跨位置核心球权释放（Usage Redistribution）：
 * 当同队高产核心（场均 >= 28 分且出场 >= 22 分钟）处于 Out / Doubtful / Questionable 时，
 * 按缺阵概率计算释出的进攻球权总量，再按剩余健康主力核心（场均 >= 18 分且出场 >= 20 分钟）
 * 的进攻权重（baseline^1.35，持球后场/侧翼略高）分配跨位置球权增幅。
 */
function buildUsageRedistributionIndex(players, injuries) {
  const result = new Map();
  const roster = players ?? [];
  const statuses = new Map(Object.entries(injuries?.statuses ?? {}).map(([id, st]) => [String(id), st]));
  for (const st of injuries?.restricted ?? []) {
    if (st?.id != null && !statuses.has(String(st.id))) statuses.set(String(st.id), st);
  }
  if (!statuses.size) return result;

  const byTeam = new Map();
  for (const p of roster) {
    if (p.active === false) continue;
    const team = String(p.team ?? '');
    if (!team) continue;
    const logged = Number(p.currentSeasonStats?.averageFantasy);
    const baseline = Number.isFinite(logged) && logged > 0 ? logged : statScore(p);
    const mins = playerMinuteBaseline(p);
    if (!Number.isFinite(baseline) || baseline <= 0) continue;
    if (!byTeam.has(team)) byTeam.set(team, []);
    byTeam.get(team).push({
      id: String(p.id),
      name: p.name ?? p.englishName ?? String(p.id),
      position: p.position,
      positionRaw: String(p.positionRaw ?? '').toUpperCase(),
      energy: Number(p.energy ?? 0),
      baseline,
      mins,
    });
  }

  for (const [, teamPlayers] of byTeam) {
    const missingStars = [];
    for (const p of teamPlayers) {
      const st = statuses.get(p.id);
      if (!st) continue;
      const key = String(st.key ?? '').toLowerCase();
      if (!['out', 'doubtful', 'questionable'].includes(key)) continue;
      const absenceShare = 1 - probability(st);
      if (absenceShare <= 0) continue;
      if ((p.baseline >= 28 || p.energy >= 28) && p.mins >= 22) {
        missingStars.push({
          id: p.id,
          name: p.name,
          key,
          label: st.label ?? key,
          absenceShare,
          vacatedLoad: p.baseline * absenceShare,
        });
      }
    }
    if (!missingStars.length) continue;

    const totalVacatedLoad = missingStars.reduce((sum, s) => sum + s.vacatedLoad, 0);
    const confirmedOutCount = missingStars.filter(s => s.key === 'out' || s.key === 'doubtful').length;
    const missingIdSet = new Set(missingStars.map(s => s.id));

    // 计算球队前 5 主力核心总产出，用以衡量本次缺阵带走了全队多少进攻占比（单核队 vs 四巨头队核心区分）
    const topFiveRotation = teamPlayers
      .filter(p => p.mins >= 18)
      .sort((a, b) => b.baseline - a.baseline)
      .slice(0, 5);
    const teamCoreLoad = Math.max(90, topFiveRotation.reduce((sum, p) => sum + p.baseline, 0));
    const vacatedTeamShare = clamp(totalVacatedLoad / teamCoreLoad, 0, 0.85);

    // 统计队内当前健康（可出战 >= 75%）的高产核心人数（>= 28 分）：
    // 剩余 0–1 核 = 单核/无核高集中接管（如马刺缺文班、或 76 人三核全缺只剩马克西）；
    // 剩余 3+ 核 = 多核深度分摊（如 76 人四巨头只缺 1 人），单人涨幅自动收敛。
    const activeStarCount = teamPlayers.filter(p => {
      if (missingIdSet.has(p.id)) return false;
      const st = statuses.get(p.id);
      const avail = st ? probability(st) : 1;
      return avail >= 0.75 && (p.baseline >= 28 || p.energy >= 28) && p.mins >= 22;
    }).length;

    const concentrationMult = activeStarCount === 0 ? 1.28
      : activeStarCount === 1 ? 1.12
      : activeStarCount === 2 ? 0.92
      : 0.68;
    const archetypeLabel = activeStarCount === 0 ? '单核缺阵高集中'
      : activeStarCount === 1 ? '单核主攻接管'
      : activeStarCount === 2 ? '双核均衡分摊'
      : '多核深度分摊';

    // 承接球权的必须是队内健康（非 Out/D/Q）且具备稳定球权的核心轮换（场均 >= 18 分、出场 >= 20 分钟）
    const recipients = teamPlayers
      .filter(p => {
        if (missingIdSet.has(p.id)) return false;
        const st = statuses.get(p.id);
        const avail = st ? probability(st) : 1;
        return avail >= 0.75 && p.baseline >= 18 && p.mins >= 20;
      })
      .map(p => {
        const isBallHandler = p.position === 'back' || p.positionRaw.includes('G');
        const weight = Math.pow(p.baseline, 1.35) * (isBallHandler ? 1.15 : 1.0);
        return { ...p, weight };
      })
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 4);

    if (!recipients.length) continue;
    const totalWeight = recipients.reduce((sum, r) => sum + r.weight, 0);
    if (totalWeight <= 0) continue;

    // 球权转化率与封顶上限均由「缺阵全队产出占比 × 剩余核心集中度」动态决定
    const effectiveTransferRate = clamp(0.24 * (0.72 + vacatedTeamShare * 1.15) * concentrationMult, 0.12, 0.44);
    const confirmedCapScale = confirmedOutCount >= 1 ? 1.0 : 0.82;
    const dynamicCap = Number(clamp(
      (0.05 + vacatedTeamShare * 0.38 * (activeStarCount <= 1 ? 1.12 : activeStarCount === 2 ? 0.90 : 0.68)) * confirmedCapScale,
      0.06,
      0.24
    ).toFixed(3));

    for (const r of recipients) {
      const share = r.weight / totalWeight;
      const addedPts = totalVacatedLoad * effectiveTransferRate * share;
      const linearRatio = addedPts / Math.max(18, r.baseline);
      // 温和边际递减曲线，避免多核同时缺阵时线性失控
      const rawBoost = 0.28 * (1 - Math.exp(-linearRatio / 0.22));
      result.set(r.id, {
        rawBoost,
        dynamicCap,
        share,
        vacatedTeamShare: Number(vacatedTeamShare.toFixed(3)),
        teamCoreLoad: round(teamCoreLoad),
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
  if(replacementIndex){
    const playerId=String(player.id),team=String(player.team??'');
    const info=replacementIndex.teamDistributions.get(team);
    if(!info)return {addedMinutes:0,missingTeammates:0};
    // Note: original code excludes playerId from `unavailable`, so if player itself was in `unavailable`,
    // it wouldn't be in `healthyPool` anyway (rawAdded=0) and missingTeammates is unavailableCount - 1.
    const selfUnavailable=info.unavailableIds.has(playerId);
    const missingTeammates=info.unavailableCount-(selfUnavailable?1:0);
    if(missingTeammates<=0)return {addedMinutes:0,missingTeammates:0};
    const rawAdded=selfUnavailable?0:(info.recipientMinutes.get(playerId)??0);
    const scale=clamp((Number(weight)||.18)/.18,.65,1.35);
    const baseline=replacementIndex.minutesById.get(playerId)??playerMinuteBaseline(player);
    const addedMinutes=clamp(rawAdded*scale,0,Math.min(8,Math.max(0,40-baseline)));
    return {addedMinutes,missingTeammates};
  }
  const roster=players??[];
  const rosterById=new Map(roster.map(item=>[String(item.id),item]));
  const statuses=new Map(Object.entries(injuries?.statuses??{}).map(([id,status])=>[String(id),status]));
  for(const status of injuries?.restricted??[])if(status?.id!=null&&!statuses.has(String(status.id)))statuses.set(String(status.id),status);
  const roles=new Map(roster.map(item=>[String(item.id),roleDistribution(item,positionIndex?.get(String(item.id)))]));
  const playerId=String(player.id),team=String(player.team??'');
  const unavailable=[];
  for(const [id,status] of statuses){
    const key=String(status?.key??'').toLowerCase();
    if(!['out','doubtful','questionable'].includes(key))continue;
    const teammate=rosterById.get(id);
    if(!teammate||id===playerId||String(teammate.team??'')!==team||teammate.active===false)continue;
    const absenceShare=1-probability(status),minutes=playerMinuteBaseline(teammate),role=roles.get(id);
    if(absenceShare<=0||minutes<=0||!role||!Object.keys(role).length)continue;
    unavailable.push({id,minutes:Math.min(40,minutes)*absenceShare,role});
  }
  if(!unavailable.length)return {addedMinutes:0,missingTeammates:0};
  const recipientMinutes=new Map();
  for(const absent of unavailable){
    const pool=roster.filter(item=>String(item.team??'')===team&&item.active!==false&&!unavailable.some(other=>other.id===String(item.id))&&playerMinuteBaseline(item)>0)
      .map(item=>({item,id:String(item.id),minutes:playerMinuteBaseline(item),overlap:roleOverlap(roles.get(String(item.id)),absent.role),availability:statuses.has(String(item.id))?probability(statuses.get(String(item.id))):1}))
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
  const rawAdded=recipientMinutes.get(playerId)??0;
  const scale=clamp((Number(weight)||.18)/.18,.65,1.35);
  const addedMinutes=clamp(rawAdded*scale,0,Math.min(8,Math.max(0,40-playerMinuteBaseline(player))));
  return {addedMinutes,missingTeammates:unavailable.length};
}

function injuryHardExclude(item) {
  const key=String(item?.key??'').toLowerCase();
  const label=String(item?.label??'');
  return ['out','questionable','doubtful'].includes(key) || /缺阵|出战成疑|存疑|大概率缺阵/.test(label);
}

function statScore(p) {
  const s = (mult) => Number(p[mult] ?? 0);
  const current = (s('points') + 1.2*s('rebounds') + 1.5*s('assists') + 3*s('steals') + 3*s('blocks') - s('turnovers'));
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
    const favoriteSign=market.spreadFavorite==='home'?'-':market.spreadFavorite==='away'?'+':null;
    const spreadFromHome=finiteLine(market.spreadFromHome)??(spread==null?null:(market.spreadFavorite==='home'?-Math.abs(spread):market.spreadFavorite==='away'?Math.abs(spread):null));
    return {oddsTotal:total,totalMarketId:total==null?null:'playsport:international:totals',spread:spread==null?null:Number(Math.abs(spread).toFixed(1)),spreadFavorite:favorite,spreadFromHome,spreadText:spread==null?null:`${favorite??'主队'} ${favoriteSign??''}${Math.abs(spread).toFixed(1)}`,oddsSource:'playsport'};
  }
  const total=marketLine(fixture,'totals');
  const home=marketLine(fixture,'spreads');
  const away=marketLine(fixture,'spreads');
  const spread=home.line??away.line;
  const homeAbbr=fixture?.participant1Abbr;
  const favorite=spread==null?null:(spread<0?homeAbbr:fixture?.participant2Abbr);
  return {oddsTotal:total.line,totalMarketId:total.marketId,spread:spread==null?null:Number(Math.abs(spread).toFixed(1)),spreadFavorite:favorite,spreadFromHome:spread==null?null:Number(spread),spreadText:spread==null?null:`${favorite??'主队'} ${spread<0?'-':'+'}${Math.abs(spread).toFixed(1)}`,oddsSource:fixture?'oddspapi':null};
}

function findOdds(fixtures, game) {
  return fixtures.find(f => f.participant1Abbr === game.home && f.participant2Abbr === game.away
    && (f.source!=='playsport'||!f.scheduleDate||f.scheduleDate===game.date));
}

function findOddsWithFallback(primary, fallback, game){
  const original=findOdds(primary,game);
  if(original&&(marketLine(original,'totals').line!=null||marketLine(original,'spreads').line!=null))return original;
  return findOdds(fallback,game)??original;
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
