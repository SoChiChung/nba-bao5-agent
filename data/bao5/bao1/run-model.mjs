#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Bao5, loadConfig } from './bao5.mjs';
import { loadPlaySportOdds } from '../../odds/playsport/loader.mjs';
import { attachPlayerActualsFromLogs, buildDashboardData, calcBao5Score, compareSubmittedWithModel, deriveCalibration, mergeConfirmedStarters, mergeTodayInjuryChanges, optimizeLineup, playerForecastSnapshot, prepareHistoryForCalibration, ROOT, writePicks, selectAutoMode } from '../../../src/model.mjs';
import { appendLineupChangeLog, buildLineupChangeDiff } from '../../../src/advanced-context.mjs';
import { attachPreseasonStats, currentNBASeasonLabel, isPreseasonGame } from '../../../src/preseason-stats.mjs';
import { refreshCurrentSeasonLogs } from '../../history-player/refresh-current-season.mjs';
import { refreshAdvancedContext } from '../../history-player/fetch-advanced-context.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const historyFile=path.join(here,'model-history.json');
const stateFile=path.join(here,'scheduler-state.json');
const logFile=path.join(here,'automation.log');
const hourlyLogFile=path.join(here,'hourly-operations.jsonl');
const runsFile=path.join(here,'automation-runs.json');
const log=[];
const runStartedAt=new Date().toISOString();
const say=s=>{log.push(`[${new Date().toISOString()}] ${s}`);console.log(s);};
const run=(file,args)=>{
  const result=spawnSync(process.execPath,[path.resolve(here,file),...args],{cwd:ROOT,encoding:'utf8',timeout:120_000});
  if(result.stdout)process.stdout.write(result.stdout);
  if(result.stderr)process.stderr.write(result.stderr);
  if(result.status!==0)throw new Error(`${file} 失败（退出码 ${result.status}）`);
};
const runPython=(file,args)=>{
  const python=process.env.PYTHON??(process.platform==='win32'?'python':'python3');
  const result=spawnSync(python,[path.resolve(ROOT,file),...args],{cwd:ROOT,encoding:'utf8',timeout:120_000});
  if(result.stdout)process.stdout.write(result.stdout);
  if(result.stderr)process.stderr.write(result.stderr);
  if(result.status!==0)throw new Error(`${file} 失败（退出码 ${result.status??'未知'}）${result.error?`: ${result.error.message}`:''}`);
};
const readJson=rel=>JSON.parse(fs.readFileSync(path.join(ROOT,rel),'utf8'));
const writeJsonWithRetry=(file,data)=>{
  for(let attempt=0;;attempt++){
    try{return fs.writeFileSync(file,data,'utf8');}
    catch(error){
      const transient=['UNKNOWN','EBUSY','EPERM','EACCES'].includes(error.code);
      if(!transient||attempt>=5)throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100*(attempt+1));
    }
  }
};
const readHistory=()=>{try{return JSON.parse(fs.readFileSync(historyFile,'utf8'));}catch{return[];}};
const saveHistory=rows=>{
  // model-history can exceed 30 MB. Write a complete sibling file first so a
  // transient Windows read lock never leaves the live history truncated.
  const tempFile=`${historyFile}.${process.pid}.${Date.now()}.tmp`;
  const data=JSON.stringify(rows,null,2)+'\n';
  try{
    writeJsonWithRetry(tempFile,data);
    for(let attempt=0;;attempt++){
      try{return fs.renameSync(tempFile,historyFile);}
      catch(error){
        const transient=['UNKNOWN','EBUSY','EPERM','EACCES'].includes(error.code);
        if(!transient||attempt>=5)throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100*(attempt+1));
      }
    }
  }catch(error){
    try{fs.rmSync(tempFile,{force:true});}catch{}
    throw error;
  }
};
const readState=()=>{try{return JSON.parse(fs.readFileSync(stateFile,'utf8'));}catch{return{};}};
const saveState=state=>writeJsonWithRetry(stateFile,JSON.stringify(state,null,2)+'\n');
function saveRunReport(status,error=null,cachedTopFiveStore=null){
  const lineupStore=cachedTopFiveStore??(()=>{try{return JSON.parse(fs.readFileSync(path.join(ROOT,'data','bao5','scores','top-five-lineups.json'),'utf8'));}catch{return {dates:{}};}})();
  const report={id:process.env.GITHUB_RUN_ID??`local-${Date.now()}`,runNumber:process.env.GITHUB_RUN_NUMBER??null,workflow:process.env.GITHUB_WORKFLOW??'BAO5 lineup assistant',event:process.env.GITHUB_EVENT_NAME??'local',startedAt:runStartedAt,finishedAt:new Date().toISOString(),status,summary:status==='success'?'自动更新完成':`自动更新失败：${error?.message??'未知错误'}`,processedDates:log.filter(x=>/检查赛程日/.test(x)).map(x=>x.match(/检查赛程日 (\d{4}-\d\d-\d\d)/)?.[1]).filter(Boolean),settledDates:log.filter(x=>/从 BAO5 日榜回填|自动回填实际得分/.test(x)).map(x=>x.match(/(\d{4}-\d\d-\d\d)/)?.[1]).filter(Boolean),topFiveDates:Object.entries(lineupStore.dates??{}).map(([dateKey,day])=>({dateKey,lineups:day.lineups?.length??0})).filter(x=>x.lineups),learning:log.find(x=>x.includes('前五选人学习样本'))?.replace(/^.*?前五选人学习样本：/, '')??'',messages:[...log,...(error?[`失败：${error.stack??error.message}`]:[])].slice(-100)};
  let store={runs:[]};try{store=JSON.parse(fs.readFileSync(runsFile,'utf8'));}catch{}store.runs??=[];store.runs=[report,...store.runs.filter(x=>x.id!==report.id)].slice(0,100);writeJsonWithRetry(runsFile,JSON.stringify(store,null,2)+'\n');
  fs.appendFileSync(hourlyLogFile,JSON.stringify({type:'workflow-run',...report})+'\n','utf8');
}

let topFiveStore={dates:{},checkedDates:{}};
try {
  if(process.env.BAO5_BACKFILL_ONLY!=='true'){
    try{runPython('data/position/fetch_hb.py',['--if-stale']);}
    catch(error){say(`位置防守数据刷新失败，继续沿用现有快照：${error.message}`);}
    if(process.env.GITHUB_ACTIONS!=='true'){
      try{run('../../player-position/fetch-positions.mjs',['--if-stale']);}
      catch(error){say(`球员位置占比刷新失败，继续沿用现有位置快照：${error.message}`);}
    }
  }
  const cfg=loadConfig();
  const api=new Bao5({baseUrl:cfg.baseUrl});
  await api.login(cfg.email,cfg.password);
  let [players,games]=await Promise.all([api.getPlayers(),api.getSchedule()]);
  const backfillOnly=process.env.BAO5_BACKFILL_ONLY==='true';
  if(!backfillOnly){
    try{
      const updated=await refreshCurrentSeasonLogs(api,players,{log:say});
      if(updated.skipped)say(`球员历史对位仍在每日刷新周期内（${updated.updatedAt??'无更新时间'}），本次跳过拉取`);
    }catch(error){say(`球员历史对位刷新失败，继续沿用现有快照：${error.message}`);}
    try{
      const advUpdated=await refreshAdvancedContext({bao5Players:players,log:say});
      if(advUpdated.skipped)say(`移动端首发与高阶赛果库仍在每周日刷新周期内（${advUpdated.games} 场，上次 ${advUpdated.updatedAt??'未知'}），本次跳过拉取`);
    }catch(error){say(`移动端首发与高阶赛果周度刷新失败，继续沿用现有快照：${error.message}`);}
  }
  if(backfillOnly){
    say('赛果回填模式：跳过球员统计刷新，仅读取名单和赛程');
  }else{
    const firstSlateDate=games.filter(g=>g.status!==3&&Date.parse(g.utc)>Date.now()).map(g=>g.date).sort()[0];
    const firstSlateGames=games.filter(g=>g.date===firstSlateDate);
    const firstSlateIsPreseason=firstSlateGames.some(isPreseasonGame);
    const teamCodes=new Set(firstSlateGames.flatMap(g=>[g.home,g.away]));
    const enriched=await attachPreseasonStats(api,players,{teamCodes,refresh:firstSlateIsPreseason,cachePath:path.join(ROOT,'data','bao5','bao1','preseason-player-stats.json')});
    players=enriched.players;
    say(`${firstSlateIsPreseason?'季前赛':'常规赛'}球员参考：季前赛缓存覆盖 ${enriched.covered} 人${enriched.fetched?`，本次更新 ${enriched.fetched} 人`:''}${enriched.staleFailures?`，${enriched.staleFailures} 人请求失败并回退缓存/基准`:''}`);
  }
  const scoreDate=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const settledDate=games.filter(g=>g.status===3&&g.date).map(g=>g.date).sort().at(-1);
  const history=readHistory();
  const playerNames=new Map(players.map(p=>[String(p.id),p.name??p.englishName??String(p.id)]));
  const settledDates=[...new Set(games.filter(g=>g.status===3&&g.date).map(g=>g.date))].sort();
  const datesToBackfill=[...new Set([...settledDates,...history.map(x=>x.dateKey).filter(Boolean)])];
  const fullBackfill=process.argv.includes('--full-backfill')||process.env.BAO5_FULL_BACKFILL==='true';
  const settledSet=new Set(settledDates);
  const recentSettledDates=new Set(settledDates.slice(-2));
  const staleCutoffDate=settledDates.length>3?settledDates[settledDates.length-4]:'';
  const lineupFile=path.join(ROOT,'data','bao5','scores','top-five-lineups.json');
  topFiveStore={dates:{},checkedDates:{}};try{topFiveStore=JSON.parse(fs.readFileSync(lineupFile,'utf8'));}catch{}topFiveStore.dates??={};topFiveStore.checkedDates??={};
  const backfillStartMs=Date.now();
  let cachedBackfillDates=0,fetchedBackfillDates=0,historyDirty=false,topFiveDirty=false;
  for(const dateKey of datesToBackfill){
    const scoreFile=path.join(ROOT,'data','bao5','scores',`rankings_${dateKey}.json`);
    const oldSnapshot=(()=>{try{return JSON.parse(fs.readFileSync(scoreFile,'utf8'));}catch{return {};}})();
    const historyRow=history.find(x=>x.dateKey===dateKey);
    const existingTopFive=topFiveStore.dates[dateKey];
    const isSettledDate=settledSet.has(dateKey);
    const isRecentSettled=recentSettledDates.has(dateKey);
    const hasSettledRankings=oldSnapshot?.mine?.day?.settled===true
      &&Number(oldSnapshot?.mine?.day?.rank)>0
      &&Array.isArray(oldSnapshot?.board)&&oldSnapshot.board.length>0
      &&oldSnapshot?.boardSource===`/api/rankings?period=day&date=${dateKey}`
      &&!oldSnapshot?.boardError;
    const isOldClearedSnapshot=Boolean(staleCutoffDate)&&dateKey<staleCutoffDate&&Boolean(oldSnapshot?.updatedAt);
    const hasCompleteTopFive=(existingTopFive?.lineups?.length??0)>=5
      ||Boolean(topFiveStore.checkedDates?.[dateKey])
      ||(isOldClearedSnapshot&&!(oldSnapshot?.board?.length));
    const historySynced=!oldSnapshot?.mine?.day?.settled
      ||!Number(oldSnapshot?.mine?.day?.rank)
      ||(historyRow?.settled===true&&Number.isFinite(Number(historyRow?.actualTotal)));
    // 已结算且已落盘的稳定历史日期直接复用本地缓存，避免每 5 分钟全量重抓 50+ 天。
    // 最近 2 个已结算日若尚未拿到完整结算与前五缓存，或传入 --full-backfill 时才发起请求。
    if(!fullBackfill&&isSettledDate&&(!isRecentSettled||hasSettledRankings)&&(hasSettledRankings||isOldClearedSnapshot)&&hasCompleteTopFive&&historySynced){
      cachedBackfillDates++;
      continue;
    }
    fetchedBackfillDates++;
    const [boardResult,myResult,ownLineupResult]=await Promise.all([
      api.get(`/api/rankings?period=day&date=${encodeURIComponent(dateKey)}`),
      api.get(`/api/rankings?mine=1&date=${encodeURIComponent(dateKey)}`),
      api.get(`/api/lineups?date=${encodeURIComponent(dateKey)}`),
    ]);
    // 口径校验（2026-10-13 修）：只认响应体 date，不信回显的 period。
    //   旧实现 `dailyRankings.length?dailyRankings:oldSnapshot.board` 会把上一份
    //   已被污染的 board 继承下来，日榜前五因此取到赛季总榜的人。
    let dailyRankings=[];let boardError=null;
    if(!boardResult.ok)boardError=`HTTP ${boardResult.status}`;
    else if(!Array.isArray(boardResult.json?.rows))boardError='响应无 rows 数组';
    else if(boardResult.json.date!==dateKey)boardError=`日期回落：请求 ${dateKey} 实返 ${boardResult.json.date}`;
    else if(boardResult.json.rows.length&&boardResult.json.rows.every(x=>Number(x.score)===0))boardError=`${dateKey} 尚未结算（全 0 分）`;
    else dailyRankings=boardResult.json.rows;
    if(boardError)console.warn(`[日榜] ${dateKey} ${boardError}，board 置空且不继承旧快照`);
    const mine=myResult.json?.mine?.day;
    const ownIds=ownLineupResult.ok?(ownLineupResult.json?.lineup?.playerIds??[]).map(String):[];
    fs.mkdirSync(path.dirname(scoreFile),{recursive:true});
    // 有效数据判定（2026-11-02 修）：
    //   `rank === 0` 是站上「该日无数据」的哨兵值（季前赛日榜已被清理、或比赛日未开赛）。
    //   旧实现写 `mine: myResult.json?.mine ?? oldSnapshot.mine`，但此时 mine 是个
    //   `{rank:0,score:0,total:0,settled:false}` 的**非空对象**，不会走 ?? 兜底，
    //   于是把历史快照整份覆写成 0 —— 实测 rankings_2026-10-04 ~ 10-17 共 14 份被毁。
    //   同一原则也适用于 board：抓到空数组时保留上次成功数据，绝不清空。
    const mineValid=Number(mine?.rank)>0;
    const keptMine=mineValid?myResult.json.mine:oldSnapshot.mine;
    const keptBoard=dailyRankings.length?dailyRankings:(Array.isArray(oldSnapshot.board)?oldSnapshot.board:[]);
    const gotFreshData=mineValid||dailyRankings.length>0;
    writeJsonWithRetry(scoreFile,JSON.stringify({
      ...oldSnapshot,
      fetchedAt:gotFreshData?new Date().toISOString():(oldSnapshot.fetchedAt??new Date().toISOString()),
      updatedAt:new Date().toISOString(),
      date:dateKey,
      userId:api.user?.id??oldSnapshot.userId,
      displayName:api.user?.displayName??oldSnapshot.displayName,
      mine:keptMine,
      boardCount:keptBoard.length,
      board:keptBoard,
      boardError,
      boardSource:`/api/rankings?period=day&date=${dateKey}`,
      source:{mine:`/api/rankings?mine=1&date=${dateKey}`,board:`/api/rankings?period=day&date=${dateKey}`},
      ...(gotFreshData?{}:{stale:true}),
    },null,2)+'\n');
    let currentHistory=historyRow;
    if(currentHistory?.players?.length){currentHistory.playerNames=currentHistory.players.map(id=>playerNames.get(String(id))??`球员 ${id}`);}
    if(currentHistory&&ownLineupResult.ok&&ownIds.length){currentHistory.bao5Players=ownIds;currentHistory.bao5PlayerNames=ownIds.map(id=>playerNames.get(id)??`球员 ${id}`);currentHistory.bao5LineupSource=`/api/lineups?date=${dateKey}`;historyDirty=true;}
    const dateGames=games.filter(game=>game.date===dateKey);
    const phase=dateGames.length?(dateGames.some(isPreseasonGame)?'preseason':'regular'):historyRow?.phase;
    // settled 同理：rank===0 时接口回的是 settled:false，不能据此把已结算记录改回未结算，
    // 否则 deriveCalibration / selectAutoMode 会静默丢掉这些样本。
    if(historyRow){if(phase)historyRow.phase=phase;if(mineValid&&typeof mine?.settled==='boolean')historyRow.settled=mine.settled;}
    if(myResult.ok&&mine?.settled===true&&Number(mine?.rank)>0&&Number.isFinite(Number(mine.score))&&isSettledDate){
      const row=historyRow??{dateKey,updatedAt:new Date().toISOString(),players:[],playerNames:[],expected:null,formation:'—',source:'settled-score-only'};
      row.phase=phase??row.phase??null;row.settled=true;row.actualTotal=Number(mine.score);row.rank=Number(mine.rank);row.rankTotal=Number(mine.total??0);row.scoreDelta=Number.isFinite(Number(row.expected))?Number((row.actualTotal-row.expected).toFixed(1)):null;row.resultSource='bao5-rankings-api';row.resultUpdatedAt=new Date().toISOString();if(!row.players?.length){row.players=[];row.playerNames=[];}if(!historyRow)history.push(row);
      currentHistory=row;
      historyDirty=true;
    }
    if(dailyRankings.length){
      const dailyTopFive=dailyRankings.filter(x=>Number(x.rank)<=5).sort((a,b)=>a.rank-b.rank);
      const fetchedLineups=await Promise.all(dailyTopFive.map(async member=>{
        const response=await api.get(`/api/lineups?date=${encodeURIComponent(dateKey)}&userId=${encodeURIComponent(member.userId)}`);const lineup=response.json?.lineup;
        // 404 = 该用户当天未提交，属正常情况，不算失败；不再静默跳过而无任何记录
        if(!Array.isArray(lineup?.playerIds)){say(`${dateKey} 第 ${member.rank} 名 ${member.displayName} 无阵容返回 (HTTP ${response.status})`);return null;}
        return {rank:Number(member.rank),userId:String(member.userId),displayName:member.displayName,score:Number(member.score),remainingSalary:member.remainingSalary??null,salaryUsed:lineup.salaryUsed??null,playerIds:lineup.playerIds.map(String),playerScores:Object.fromEntries(lineup.playerIds.map(id=>[String(id),Number(lineup.scores?.[String(id)]??0)]))};
      }));
      const lineups=[];
      for(const entry of fetchedLineups){
        if(!entry)continue;
        const existing=lineups.findIndex(x=>String(x.userId)===String(entry.userId));
        if(existing>=0)lineups[existing]=entry;else lineups.push(entry);
      }
      // 本次一份都没取到时沿用上次成功数据，绝不清空已有阵容
      const previousTopFive=topFiveStore.dates[dateKey];
      if(lineups.length){
        topFiveStore.dates[dateKey]={date:dateKey,fetchedAt:new Date().toISOString(),source:`/api/rankings?period=day&date=${dateKey}`,lineups};
        topFiveDirty=true;
      }else if(previousTopFive)console.warn(`${dateKey} 日榜前五本次 0 份，沿用上次成功数据`);
      if(isSettledDate&&mine?.settled===true){
        topFiveStore.checkedDates[dateKey]=new Date().toISOString();
        topFiveDirty=true;
      }
      for(const lineup of topFiveStore.dates[dateKey]?.lineups??[])lineup.playerNames=Object.fromEntries((lineup.playerIds??[]).map(id=>[String(id),playerNames.get(String(id))??lineup.playerNames?.[String(id)]??`球员 ${id}`]));
      say(`${dateKey} 已记录 ${topFiveStore.dates[dateKey]?.lineups?.length??0}/5 份日榜前五阵容`);
    }
    if(currentHistory&&isSettledDate){const day=topFiveStore.dates[dateKey];const common=new Map();for(const lineup of day?.lineups??[])for(const id of lineup.playerIds??[])common.set(String(id),(common.get(String(id))??0)+1);currentHistory.topFive={date:dateKey,lineups:day?.lineups??[],commonPicks:[...common].map(([id,selections])=>({id,name:playerNames.get(id)??`球员 ${id}`,selections,rate:Number((selections/Math.max(1,day?.lineups?.length??0)).toFixed(2))})).sort((a,b)=>b.selections-a.selections||a.name.localeCompare(b.name,'zh'))};historyDirty=true;}
  }
  say(`日榜与前五回填：缓存命中 ${cachedBackfillDates} 天、实时拉取 ${fetchedBackfillDates} 天，耗时 ${((Date.now()-backfillStartMs)/1000).toFixed(1)}s`);
  let playerLogStore={players:{}};
  try{playerLogStore=readJson('data/history-player/current-season-logs.json');}catch{say('球员逐场实际数据缓存不可用，本轮跳过逐人 loss 回填');}
  // 补齐已过锁定线或已完赛日期（尤其单场日完赛后不再进入 gamesToWatch 时）的锁定前球员预测快照冻结
  for(const row of history){
    if(row?.lockedPlayerForecasts?.length||!row?.playerForecasts?.length)continue;
    const tips=games.filter(g=>g.date===row.dateKey).map(g=>Date.parse(g.utc)).filter(Number.isFinite);
    const lockAt=tips.length?Math.min(...tips)-15*60_000:NaN;
    const snapAt=Date.parse(row.playerForecastAt??row.updatedAt??'');
    if((settledSet.has(row.dateKey)||(Number.isFinite(lockAt)&&Date.now()>=lockAt))&&(!Number.isFinite(lockAt)||!Number.isFinite(snapAt)||snapAt<=lockAt)){
      row.lockedPlayerForecasts=row.playerForecasts;
      row.lockedPlayerForecastAt=row.playerForecastAt??row.updatedAt??null;
      historyDirty=true;
    }
  }
  const actualsStartMs=Date.now();
  const playerActuals=attachPlayerActualsFromLogs(history,playerLogStore,settledDates,games);
  if(playerActuals.playerResults){historyDirty=true;say(`逐球员实际分回填：${playerActuals.playerResults} 条球员比赛、${playerActuals.completeModelLineups} 套完整模型阵容（${((Date.now()-actualsStartMs)/1000).toFixed(1)}s）；实际阵容变更不影响球员级 loss`);}
  if(topFiveDirty&&Object.keys(topFiveStore.dates).length){
    topFiveStore.updatedAt=new Date().toISOString();fs.mkdirSync(path.dirname(lineupFile),{recursive:true});writeJsonWithRetry(lineupFile,JSON.stringify(topFiveStore,null,2)+'\n');
  }
  const preferenceCounts=new Map();for(const day of Object.values(topFiveStore.dates))for(const lineup of day.lineups??[])for(const id of lineup.playerIds??[]){const key=String(id);const item=preferenceCounts.get(key)??{selections:0,points:0};item.selections++;item.points+=Number(lineup.playerScores?.[key]??0);preferenceCounts.set(key,item);}
  const sampleCount=Object.values(topFiveStore.dates).reduce((n,d)=>n+(d.lineups?.length??0),0);
  const lineupFeedback={preferences:[...preferenceCounts].map(([playerId,item])=>({playerId,selections:item.selections,selectionRate:Number((item.selections/Math.max(1,sampleCount)).toFixed(3)),averagePoints:Number((item.points/item.selections).toFixed(1)),name:playerNames.get(playerId)}))};
  say(`前五选人学习样本：${sampleCount} 份阵容、${lineupFeedback.preferences.length} 位独立球员；常见选人 ${lineupFeedback.preferences.slice(0,5).map(p=>`${p.name??p.playerId} ${p.selections}/${sampleCount}`).join('、')||'暂无'}`);
  for(const row of history.filter(x=>settledSet.has(x.dateKey))){const day=topFiveStore.dates[row.dateKey];if(!day)continue;if(row.topFive?.lineups?.length===day.lineups?.length&&row.playerNames?.length===(row.players?.length??0))continue;const common=new Map();for(const lineup of day.lineups??[])for(const id of lineup.playerIds??[])common.set(String(id),(common.get(String(id))??0)+1);row.playerNames=(row.players??[]).map(id=>playerNames.get(String(id))??`球员 ${id}`);row.topFive={date:row.dateKey,lineups:(day.lineups??[]).map(lineup=>({...lineup,playerNames:(lineup.playerIds??[]).map(id=>lineup.playerNames?.[String(id)]??playerNames.get(String(id))??`球员 ${id}`)})),commonPicks:[...common].map(([id,selections])=>({id,name:playerNames.get(id)??`球员 ${id}`,selections,rate:Number((selections/Math.max(1,day.lineups.length)).toFixed(2))})).sort((a,b)=>b.selections-a.selections||a.name.localeCompare(b.name,'zh'))};historyDirty=true;}
  if(backfillOnly){
    if(historyDirty)saveHistory(history);
    const training=prepareHistoryForCalibration(history,games,dateKey=>{try{return readJson(`data/bao5/scores/rankings_${dateKey}.json`);}catch{return null;}});
    const calibration=deriveCalibration(training);
    say(`15:00 赛果回填校准完成：常规赛 ${calibration.regular.count} 个已结算样本、近期 MAE ${calibration.regular.recentLoss.mae??'暂无'} 分、MAPE ${calibration.regular.recentLoss.mape??'暂无'}%、偏差 ${calibration.regular.recentLoss.bias??'暂无'} 分、系数 ${calibration.regular.factor.toFixed(3)}；季前赛 ${calibration.preseason.count} 个样本、系数 ${calibration.preseason.factor.toFixed(3)}；跳过阵容计算与提交`);
    saveRunReport('success',null,topFiveStore);
    process.exit(0);
  }
  const fullSchedule=games;
  const gamesToWatch=games.filter(g=>g.status!==3&&Number.isFinite(Date.parse(g.utc))&&Date.parse(g.utc)>Date.now()&&Date.parse(g.utc)-Date.now()<=7*86400_000);
  const schedulerState=readState();
  schedulerState.oddsAttemptedGameIds??=[];
  say('拉取每日一阵网站最新伤病报告');
  const injuryRequestDate=gamesToWatch.map(g=>g.date).sort()[0]??new Date().toISOString().slice(0,10);
  run('../injury/fetch-injuries.mjs',[`--date=${injuryRequestDate}`,'--no-names','--force']);
  const injuries=readJson('data/bao5/injury/latest.json');
  injuries.updatedAt=new Date().toISOString();
  const injuryChanges=await fetch('https://nbabao5.cn/api/nba/injury-changes',{headers:{Accept:'application/json'},signal:AbortSignal.timeout(15_000)});
  if(injuryChanges.ok){mergeTodayInjuryChanges(injuries,await injuryChanges.json());}
  // DDL 前 10~15 分钟窗口（覆盖开赛前 15~40 分钟，即 DDL 前 0~25 分钟）：主动拉取当日第一场 NBA 比赛官方首发名单。
  // 一旦球员进入官方首发五人，即视为 100% 必定出战，在模型打分前立即清除滞后的挂 Q / 存疑 / 禁选状态。
  const confirmedStarterIds=new Set();
  const confirmedNonStarterIds=new Set();
  const preDdlFirstDate=gamesToWatch.map(g=>g.date).sort()[0]??null;
  if(preDdlFirstDate){
    const dayGamesAll=gamesToWatch.filter(g=>g.date===preDdlFirstDate&&Number.isFinite(Date.parse(g.utc)));
    const firstTipMs=dayGamesAll.length?Math.min(...dayGamesAll.map(g=>Date.parse(g.utc))):NaN;
    const firstDdlMs=firstTipMs-15*60_000;
    const minsToDdl=(firstDdlMs-Date.now())/60_000;
    if(Number.isFinite(minsToDdl)&&minsToDdl>0&&minsToDdl<=25){
      const firstWaveGames=dayGamesAll.filter(g=>Date.parse(g.utc)-firstTipMs<=15*60_000);
      const maxPolls=minsToDdl>=10?3:1;
      const pollIntervalMs=75_000;
      const starterEntriesMap=new Map();
      const confirmedTeams=new Set();
      const expectedTeamCount=firstWaveGames.length*2;
      say(`进入 DDL 前 ${Math.round(minsToDdl)} 分钟首场首发窗口，拉取首场 NBA 官方首发：${firstWaveGames.map(g=>`${g.away}@${g.home}`).join('、')}`);
      for(let poll=1;poll<=maxPolls;poll++){
        for(const game of firstWaveGames){
          const gameId=game.gameId??game.id??game.game_id;
          if(!gameId)continue;
          const gameLabel=`${game.away}@${game.home}`;
          let box;
          try{box=await api.getGameBoxscore(gameId);}
          catch(error){
            say(`首场 ${gameLabel}（${gameId}）官方首发接口第 ${poll} 次读取失败：${error.message}`);
            continue;
          }
          const sides=[box.game?.homeTeam,box.game?.awayTeam].filter(Boolean);
          for(const side of sides){
            const tri=String(side.teamTricode??'').toUpperCase();
            const roster=side.players??[];
            const starters=roster.filter(p=>p.starter===1||p.starter==='1'||p.starter===true);
            if(starters.length<5)continue;
            confirmedTeams.add(`${gameId}:${tri}`);
            const sIds=new Set(starters.map(p=>String(p.personId)));
            for(const p of roster){
              const pid=String(p.personId);
              if(sIds.has(pid)){
                confirmedStarterIds.add(pid);
                confirmedNonStarterIds.delete(pid);
                starterEntriesMap.set(pid,{id:pid,name:playerNames.get(pid)??p.name??pid,gameLabel});
              }else if(!confirmedStarterIds.has(pid)){
                confirmedNonStarterIds.add(pid);
              }
            }
          }
        }
        if(confirmedTeams.size>=expectedTeamCount)break;
        const remainDdlMins=(firstDdlMs-Date.now())/60_000;
        if(poll<maxPolls&&remainDdlMins>8){
          say(`首场已确认 ${confirmedTeams.size}/${expectedTeamCount} 队首发，距 DDL 还有 ${Math.round(remainDdlMins)} 分钟，${Math.round(pollIntervalMs/1000)}s 后再查一次`);
          await new Promise(resolve=>setTimeout(resolve,pollIntervalMs));
        }else{
          break;
        }
      }
      if(starterEntriesMap.size){
        const merged=mergeConfirmedStarters(injuries,[...starterEntriesMap.values()]);
        const upgradeNote=merged.upgraded.length
          ? `；其中 ${merged.upgraded.length} 名原带伤/存疑球员升格为必定出战：${merged.upgraded.map(u=>`${playerNames.get(u.id)??u.name}(原${u.fromLabel})`).join('、')}`
          : '';
        say(`首场 NBA 官方首发已同步：${confirmedTeams.size}/${expectedTeamCount} 队共 ${merged.total} 名首发确认必定出战${upgradeNote}`);
        writeJsonWithRetry(path.join(ROOT,'data','bao5','injury','latest.json'),JSON.stringify(injuries,null,2)+'\n');
      }else{
        say(`首场 NBA 官方首发暂未完整公布（已确认 ${confirmedTeams.size}/${expectedTeamCount} 队），继续按最新伤病报告计算`);
      }
    }
  }
  try{run('../../odds/playsport/fetch-playsport.mjs',['--min-interval-minutes=30']);}
  catch(error){say(`公开盘口快照刷新失败，沿用现有盘口快照：${error.message}`);}
  let playsportMeta=(()=>{try{return readJson('data/odds/playsport/latest.json');}catch{return null;}})();
  let oddsMeta=(()=>{try{return readJson('data/odds/latest.json');}catch{return {};}})();
  const oddsRefreshInterval=8*60*60*1000;
  const priorOddsAt=Date.parse(oddsMeta?.fetchedAt??'');
  let refreshedOdds=false;
  const scheduledOddsRefresh=process.env.GITHUB_EVENT_NAME==='schedule'&&['0 11 * * *','0 16 * * *','0 22 * * *','0 19 * * *','0 0 * * *','0 6 * * *'].includes(process.env.GITHUB_EVENT_SCHEDULE);
  if(scheduledOddsRefresh||!Number.isFinite(priorOddsAt)||Date.now()-priorOddsAt>=oddsRefreshInterval){
    if(process.env.ODDSPAPI_API_KEY||fs.existsSync(path.join(ROOT,'data','odds','config.json'))){
      try{run('../../odds/fetch-odds.mjs',['--commit','--force']);oddsMeta=readJson('data/odds/latest.json');refreshedOdds=true;}catch(error){say(`Oddspapi 刷新失败，自动降级使用公开实时盘口：${error.message}`);}
    }else{
      say('未配置 Oddspapi API key，直接使用 ActionNetwork + ESPN 公开实时盘口');
    }
  }else{
    say(`Oddspapi 快照仍在 8 小时刷新周期内（${new Date(priorOddsAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})} 北京时间），本次跳过抓取`);
  }
  const freshnessLimit=8*60*60*1000;
  const oddspapiAt=Date.parse(oddsMeta?.fetchedAt??'');
  let publicOddsAt=Date.parse(playsportMeta?.capturedAt??'');
  let latestOddsAt=Math.max(Number.isFinite(oddspapiAt)?oddspapiAt:-Infinity,Number.isFinite(publicOddsAt)?publicOddsAt:-Infinity);
  if(!Number.isFinite(latestOddsAt)||Date.now()-latestOddsAt>freshnessLimit){
    try{
      run('../../odds/playsport/fetch-playsport.mjs',['--force']);
      playsportMeta=readJson('data/odds/playsport/latest.json');
      publicOddsAt=Date.parse(playsportMeta?.capturedAt??'');
      latestOddsAt=Math.max(Number.isFinite(oddspapiAt)?oddspapiAt:-Infinity,Number.isFinite(publicOddsAt)?publicOddsAt:-Infinity);
    }catch(error){
      say(`公开盘口强制兜底刷新失败：${error.message}`);
    }
  }
  if(!Number.isFinite(latestOddsAt)||Date.now()-latestOddsAt>freshnessLimit)throw new Error('所有盘口源均超过 8 小时或时间无效，停止自动提交');
  if(!Number.isFinite(Date.parse(injuries.updatedAt))||Date.now()-Date.parse(injuries.updatedAt)>30*60*1000)throw new Error('伤病数据超过 30 分钟或时间无效，停止自动提交');
  const preseasonOddsFile=oddsMeta?.tournaments?.nbaPreseason?.file??'nba-preseason/odds_2026-10-02.json';
  const nbaOddsFile=oddsMeta?.tournaments?.nba?.file??'nba/odds_2026-10-02.json';
  const readOddsSafe=rel=>{try{return readJson(path.join('data/odds',rel));}catch{return [];}};
  const odds=[...readOddsSafe(preseasonOddsFile),...readOddsSafe(nbaOddsFile)];
  const playsportOdds=loadPlaySportOdds(ROOT);
  const defenseData=readJson('data/position/defense_vs_position.json');
  const playerPositionData=readJson('data/player-position/positions.json');
  say(`球员位置占比：${playerPositionData._meta?.seasonLabel??'未知赛季'}，${playerPositionData._meta?.counts?.onRoster??0} 人，快照 ${playerPositionData._meta?.dateKey??'未知'}`);
  const defenseSeason=Object.keys(defenseData).filter(key=>/^season_\d{4}_\d{2}$/.test(key)).sort().at(-1);
  const currentDefenseSeason=`season_${currentNBASeasonLabel()}`;
  const selectedDefenseSeason=defenseData[currentDefenseSeason]?currentDefenseSeason:defenseSeason;
  const defense=selectedDefenseSeason?defenseData[selectedDefenseSeason]??[]:[];
  say(`位置防守对位：使用 ${selectedDefenseSeason?.replace('season_','')??'无数据'}；当前赛季 ${currentNBASeasonLabel()}${selectedDefenseSeason===currentDefenseSeason?'':' 暂无数据，沿用最近已有赛季'}`);
  const readScoreSnapshot=dateKey=>{try{return readJson(`data/bao5/scores/rankings_${dateKey}.json`);}catch{return null;}};
  const previous=prepareHistoryForCalibration(history,fullSchedule,readScoreSnapshot);
  const calibration=deriveCalibration(previous);
  const factors={preseason:calibration.preseason.factor,regular:calibration.regular.factor};
  const regular=calibration.regular,preseason=calibration.preseason;
  say(`常规赛校准：${regular.count} 个已结算样本，近期 MAE ${regular.recentLoss.mae??'暂无'} 分、MAPE ${regular.recentLoss.mape??'暂无'}%、偏差 ${regular.recentLoss.bias??'暂无'} 分、得分比 ${regular.recentRatio?.toFixed(3)??'暂无'}，系数 ${regular.factor.toFixed(3)}。季前赛：${preseason.count} 个已结算样本，近期 MAE ${preseason.recentLoss.mae??'暂无'} 分，系数 ${preseason.factor.toFixed(3)}`);
  const preferences=(()=>{try{return JSON.parse(fs.readFileSync(path.join(here,'preferences.json'),'utf8'));}catch{return {mode:'auto'};}})();
  const result=buildDashboardData({players,schedule:fullSchedule,injuries,odds,playsportOdds,defense,calibrationFactor:factors,mode:preferences.mode==='auto'?selectAutoMode(previous):preferences.mode,customWeights:preferences.mode==='custom'?preferences.customWeights:null,lineupFeedback:{...lineupFeedback,weight:preferences.crowdWeight??0.04}});
  const nowMs=Date.now();
  const allWatchDates=[...new Set(gamesToWatch.map(g=>g.date))].sort();
  const firstUnlockedDate=allWatchDates.find(dateKey=>{
    const tips=games.filter(g=>g.date===dateKey).map(g=>Date.parse(g.utc)).filter(Number.isFinite);
    return tips.length&&Math.min(...tips)-15*60_000>nowMs;
  });
  const upcomingDates=[...new Set([allWatchDates[0],firstUnlockedDate].filter(Boolean))].sort();
  const slates=upcomingDates.map(dateKey=>{const dayGames=games.filter(g=>g.date===dateKey);const dashboard=result.slates.find(s=>s.dateKey===dateKey);if(dashboard)return dashboard;const teams=new Set(dayGames.flatMap(g=>[g.home,g.away]));const preseason=dayGames.some(isPreseasonGame);const phaseFactor=preseason?0.84:1;const candidates=players.filter(p=>p.active!==false&&teams.has(p.team)).map(p=>{const injury=injuries.statuses?.[String(p.id)]??injuries.restricted?.find(x=>String(x.id)===String(p.id))??null;const baseScore=Number(p.average??0),projected=baseScore*phaseFactor,game=dayGames.find(g=>g.home===p.team||g.away===p.team);return {...p,injury,gameId:String(game?.gameId??game?.id??game?.game_id??''),opponent:game?(game.home===p.team?game.away:game.home):null,baseScore,projected,selectionScore:projected,value:projected/Math.max(1,Number(p.energy))};});const lineup=optimizeLineup(candidates.filter(p=>!['out','questionable','doubtful'].includes(p.injury?.key)));const startMs=Math.min(...dayGames.map(g=>Date.parse(g.utc)));return {dateKey,games:dayGames,players:candidates,lineup,startMs,lockedAt:startMs-15*60_000};});
  if(!slates.length)throw new Error('没有找到未来 7 天内可用的比赛阵容');
  const lastBaseline=Date.parse(schedulerState.lastBaselineAt??'');
  const shanghaiHour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',hourCycle:'h23'}).format(new Date()));
  const dailyRefresh=(shanghaiHour===6&&Date.now()-lastBaseline>=20*60*60_000)||!Number.isFinite(lastBaseline);
  const windows=gamesToWatch.map(g=>({game:g,mins:(Date.parse(g.utc)-Date.now())/60_000})).filter(x=>x.mins>0&&x.mins<=65);
  const nearGame=windows.length>0;
  const manual=process.env.GITHUB_EVENT_NAME==='workflow_dispatch';
  say(nearGame?`比赛窗口检查：${windows.map(x=>`${x.game.away}@${x.game.home} ${Math.round(x.mins)} 分钟`).join('，')}`:'按下一场未锁定比赛日执行阵容检查');
  let runHistory=previous;
  const failures=[];
  for(const slate of slates){
    try{
      say(`检查赛程日 ${slate.dateKey}：${slate.games.length} 场；首场锁定 ${new Date(slate.lockedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}（北京时间）`);
      if(slate.games.every(g=>g.status===3)){say(`${slate.dateKey} 全部比赛已结束，跳过阵容`);continue;}
      const prior=runHistory.find(x=>x.dateKey===slate.dateKey);
      if(!slate.lineup){say(`${slate.dateKey} 无符合健康和规则约束的阵容，跳过提交`);continue;}
      const selectedMode=prior?.selectedMode??(preferences.mode==='auto'?selectAutoMode(previous):preferences.mode);
      const modeResult=selectedMode===result.mode?result:buildDashboardData({players,schedule:fullSchedule,injuries,odds,playsportOdds,defense,calibrationFactor:factors,mode:selectedMode,customWeights:preferences.mode==='custom'?preferences.customWeights:null,lineupFeedback:{...lineupFeedback,weight:preferences.crowdWeight??0.04}});
      let lineup=modeResult.slates.find(item=>item.dateKey===slate.dateKey)?.lineup??slate.lineup;
      const lineupIds=()=>lineup.players.map(p=>String(p.id));
      // 先同步 DDL 前首场已确认的首发/替补标记，避免重复请求同一场并立即生效
      if(confirmedStarterIds.size||confirmedNonStarterIds.size){
        for(const p of slate.players??[]){
          const pid=String(p.id);
          if(confirmedStarterIds.has(pid))p.starterConfirmed=true;
          else if(confirmedNonStarterIds.has(pid))p.starterConfirmed=false;
        }
      }
      // Probe NBA boxscores in either requested per-game decision window.
      const windowGames=slate.games.filter(g=>{const m=(Date.parse(g.utc)-Date.now())/60_000;return (m<=90&&m>=55)||(m<=40&&m>=15);});
      if(windowGames.length){
        const selected=new Set(lineupIds());
        for(const game of windowGames){
          const gameId=game.gameId??game.id??game.game_id;
          if(!gameId)throw new Error(`赛程 ${game.away}@${game.home} 缺少 NBA Game ID，无法安全核实首发`);
          let box;
          try { box=await api.getGameBoxscore(gameId); }
          catch(error) {
            say(`${gameId} 官方 NBA 首发接口不可用：${error.message}；BAO5 后续比赛首发仍继续核对`);
            continue;
          }
          const sides=[box.game?.homeTeam,box.game?.awayTeam].filter(Boolean);
          for(const side of sides){
            const roster=side.players??[];
            const starters=roster.filter(p=>p.starter===1||p.starter==='1'||p.starter===true);
            if(starters.length<5){say(`${gameId} ${side.teamTricode??''} 首发尚未完整公布，暂不调整该队球员`);continue;}
            const starterIds=new Set(starters.map(p=>String(p.personId)));
            for(const p of slate.players){
              if(!roster.some(r=>String(r.personId)===String(p.id)))continue;
              p.starterConfirmed=starterIds.has(String(p.id));
              if(selected.has(String(p.id))&&!p.starterConfirmed)say(`NBA 首发已确认：${p.name}（${p.id}）未首发，将重新优化阵容`);
            }
          }
        }
        const needsSwap=lineup.players.some(p=>p.starterConfirmed===false);
        if(needsSwap){
          const swapPool=slate.players.filter(p=>p.starterConfirmed!==false&&!p.injury?.hardExclude&&!p.noCurrentSeasonMinutes&&Number(p.baseScore)>0);
          const swapOptions=slate.diversification?.enabled?{maxPerGame:slate.diversification.maxPerGame}:null;
          const optimized=(swapOptions?optimizeLineup(swapPool,150,swapOptions):null)??optimizeLineup(swapPool);
          if(!optimized)throw new Error('已确认首发不足以组成合法阵容；为避免空缺，不自动提交');
          lineup=optimized;
          say(`首发过滤后新阵容：${lineup.players.map(p=>p.name).join('、')}；预期 ${lineup.expected} 分`);
        }
      }
      const actionable=windowGames;
      if(Date.now()>=slate.lockedAt){
        let frozeSnapshot=false;
        if(prior?.playerForecasts?.length&&!prior.lockedPlayerForecasts){
          prior.lockedPlayerForecasts=prior.playerForecasts;
          prior.lockedPlayerForecastAt=prior.playerForecastAt??prior.updatedAt??null;
          frozeSnapshot=true;
        }
        // 冻结 DDL 前最后推荐：以 slate.lockedAt 为基准重算，不能因为「已存在」就跳过。
        // 旧实现 `if(prior&&!prior.lockedRecommendation)` 会让 dashboard 批量占位的旧快照永久钉死
        // （2026-11-12：展示 11-07 02:47，DDL 11-12 07:45，CI 每天跑到这里都 continue）。
        if(prior){
          const lastUpdate=[...(prior.updates??[])].filter(update=>{const at=Date.parse(update.at);return Number.isFinite(at)&&at<slate.lockedAt&&Array.isArray(update.players)&&update.players.length;}).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
          const fallback=Array.isArray(prior.players)&&prior.players.length&&Date.parse(prior.updatedAt)<slate.lockedAt?{at:prior.updatedAt,reason:'last-pre-lock-update',players:prior.players,expected:prior.expected,energy:prior.energy,formation:prior.formation,mode:prior.selectedMode}:null;
          const candidate=lastUpdate??fallback;
          const candidateAt=candidate?Date.parse(candidate.at):NaN;
          const existing=prior.lockedRecommendation;
          const existingAt=Date.parse(existing?.sourceUpdateAt??'');
          const existingLockAt=Date.parse(existing?.lockedAt??'');
          const keepExisting=Boolean(existing?.players?.length)&&Number.isFinite(existingLockAt)&&Math.abs(existingLockAt-slate.lockedAt)<60_000&&Number.isFinite(existingAt)&&(!Number.isFinite(candidateAt)||existingAt>=candidateAt);
          if(!keepExisting&&Array.isArray(candidate?.players)&&candidate.players.length){
            const sourceAge=slate.lockedAt-Date.parse(candidate.at);
            prior.lockedRecommendation={lockedAt:new Date(slate.lockedAt).toISOString(),sourceUpdateAt:candidate.at,source:candidate.reason==='dashboard-display'?'dashboard-display':candidate.reason==='submitted-lineup-backfill'?'submitted-lineup-backfill':'model-update',reason:candidate.reason??'last-pre-lock-update',players:candidate.players.map(String),expected:candidate.expected??null,energy:candidate.energy??prior.energy??null,formation:candidate.formation??prior.formation??null,mode:candidate.mode??prior.selectedMode??'legacy',stale:!Number.isFinite(sourceAge)||sourceAge>6*60*60_000,staleHours:Number.isFinite(sourceAge)?Math.round(sourceAge/3_600_000):null};
            frozeSnapshot=true;
            say(`${slate.dateKey} 已冻结 DDL 前最后推荐（${prior.lockedRecommendation.players.join('、')}${prior.lockedRecommendation.stale?`；⚠ 快照早于 DDL ${prior.lockedRecommendation.staleHours} 小时`:''}）`);
          }
        }
        if(frozeSnapshot)historyDirty=true;
        say(`${slate.dateKey} 已超过 BAO5 当日首场锁定线；仅保留首发/赔率检查，不覆盖阵容`);continue;
      }
      const lineupLocksAt=Math.min(...slate.games.filter(g=>g.status!==3).map(g=>Date.parse(g.utc)-15*60_000));
      if(Date.now()>=lineupLocksAt)throw new Error('处理期间已进入当日首场 BAO5 锁定时间');
      if(lineup.players.length!==5||lineup.energy>150||!['2前3后','3前2后'].includes(lineup.formation))throw new Error(`模型阵容校验失败：人数 ${lineup.players.length}、能量 ${lineup.energy}、阵型 ${lineup.formation}`);
      const picksPath=writePicks(slate.dateKey,lineupIds());
      const forecastSlate=modeResult.slates.find(item=>item.dateKey===slate.dateKey)??slate;
      // 若在赛前窗口核对过首发，将 starterConfirmed 同步到 forecastSlate，确保比对已提交阵容时也能识别未首发
      const starterMap=new Map((slate.players??[]).filter(p=>typeof p.starterConfirmed==='boolean').map(p=>[String(p.id),p.starterConfirmed]));
      if(starterMap.size){
        for(const p of forecastSlate.players??[]){
          if(starterMap.has(String(p.id)))p.starterConfirmed=starterMap.get(String(p.id));
        }
      }
      const current=await api.getLineup(slate.dateKey);
      const oldIds=(current.json?.lineup?.playerIds??[]).map(String);
      const comparison=compareSubmittedWithModel(forecastSlate,oldIds,lineup,{nowMs:Date.now()});
      const same=comparison.same;
      const updateReason=dailyRefresh?'daily-refresh':windowGames.length&&windowGames.every(g=>Date.parse(g.utc)-Date.now()<=25*60_000)?'pre-tip-25m-final':windowGames.length?'pre-tip-starters':'schedule-window';
      const baselinePrevIds=(prior?.players?.length===5?prior.players:oldIds).map(String);
      const modelChangeLog=buildLineupChangeDiff(baselinePrevIds,lineup,forecastSlate,updateReason);
      const submittedChangeLog=oldIds.length===5?buildLineupChangeDiff(oldIds,lineup,forecastSlate,`vs-submitted:${updateReason}`):null;
      const activeChangeLog=submittedChangeLog??modelChangeLog;
      if(activeChangeLog){
        say(`${slate.dateKey} [阵容变动思考] ${activeChangeLog.summary}`);
        appendLineupChangeLog(ROOT,{...activeChangeLog,source:'scheduled-model',mode:selectedMode});
      }
      let submissionStatus='submitted-verified';
      let expectedSubmittedIds=lineup.players.map(p=>String(p.id));
      if(same){
        submissionStatus='unchanged-verified';
        say(`${slate.dateKey} 当前阵容与模型结果一致，无需重复提交`);
      }else if(!comparison.shouldReplace){
        submissionStatus=comparison.action==='defer-price-lock'?'deferred-price-lock':'kept-higher-submitted';
        expectedSubmittedIds=oldIds;
        say(`${slate.dateKey} [锁价/比对保护] ${comparison.reason}${comparison.warnings.length?`；注意：${comparison.warnings.join('、')}`:''}`);
      }else{
        say(`${slate.dateKey} ${comparison.hasSubmitted?`[比对换阵] ${comparison.reason}；`:''}模型阵容 ${lineup.formation}、能量 ${lineup.energy}/150、预期 ${lineup.expected} 分；提交更新`);
        run('auto-lineup.mjs',['--picks',path.relative(ROOT,picksPath),'--date',slate.dateKey,'--commit']);
      }
      const verification=await api.getLineup(slate.dateKey);
      const submitted=(verification.json?.lineup?.playerIds??[]).map(String);
      if(expectedSubmittedIds.length!==submitted.length||!expectedSubmittedIds.every(id=>submitted.includes(id)))throw new Error('提交后回读阵容与预期结果不一致');
      const verifiedAt=new Date().toISOString();
      const row={...prior,dateKey:slate.dateKey,phase:slate.phase==='Preseason'?'preseason':'regular',settled:prior?.settled===true,updatedAt:verifiedAt,players:lineup.players.map(p=>p.id),expected:lineup.expected,energy:lineup.energy,formation:lineup.formation,source:'scheduled-model',selectedMode,weights:modeResult.weights,playerForecasts:playerForecastSnapshot(forecastSlate,players),playerForecastAt:verifiedAt,oddsFetchedAt:oddsMeta.fetchedAt,injuryDate:injuries.serverDate,injuryUpdatedAt:injuries.updatedAt,lineupComparison:comparison,submission:{status:submissionStatus,verifiedAt,playerIds:submitted,comparison:{action:comparison.action,submittedExpected:comparison.submittedExpected,submittedEnergy:comparison.submittedEnergy,modelExpected:comparison.modelExpected,modelEnergy:comparison.modelEnergy,delta:comparison.delta,priceLockedBonus:comparison.priceLockedBonus,overCap:comparison.overCap,reason:comparison.reason}},updates:[...(prior?.updates??[]),{at:verifiedAt,reason:updateReason,games:windowGames.map(g=>g.gameId??g.id??g.game_id),players:lineup.players.map(p=>p.id),expected:lineup.expected,energy:lineup.energy,formation:lineup.formation,mode:selectedMode,weights:modeResult.weights,submission:submissionStatus,comparisonAction:comparison.action,submittedExpected:comparison.submittedExpected,submittedEnergy:comparison.submittedEnergy,...(activeChangeLog?{changeLog:activeChangeLog}:{})}],...(prior?.lockedPlayerForecasts?{lockedPlayerForecasts:prior.lockedPlayerForecasts,lockedPlayerForecastAt:prior.lockedPlayerForecastAt}:{}),...(prior?.settled===true&&prior.actualTotal!=null?{actualTotal:prior.actualTotal,scoreDelta:Number((prior.actualTotal-lineup.expected).toFixed(1)),resultSource:prior.resultSource}:{})};
      runHistory=[...runHistory.filter(x=>x.dateKey!==row.dateKey),row].sort((a,b)=>a.dateKey.localeCompare(b.dateKey));
      historyDirty=true;
      const finalNames=submissionStatus==='submitted-verified'||submissionStatus==='unchanged-verified'?lineup.players.map(p=>p.name):(comparison.submittedNames??submitted);
      say(`${slate.dateKey} 已确认 BAO5 阵容（${submissionStatus}）：${finalNames.join('、')}`);
    }catch(error){failures.push(`${slate.dateKey}: ${error.message}`);say(`${slate.dateKey} 处理失败：${error.message}`);}
  }
  // Prefer the platform's settled daily score; retain official NBA box scores as a fallback.
  if(settledDate){
    try {
      const settled=await api.get(`/api/rankings?mine=1&date=${encodeURIComponent(settledDate)}`);
      const mine=settled.json?.mine?.day;
      if(settled.ok&&mine?.settled===true&&Number(mine?.rank)>0&&Number.isFinite(Number(mine.score))){
        const row=runHistory.find(x=>x.dateKey===settledDate);
        if(row&&!Number.isFinite(row.actualTotal)){row.settled=true;row.actualTotal=Number(mine.score);row.rank=Number(mine.rank);row.rankTotal=Number(mine.total??0);row.scoreDelta=Number((row.actualTotal-row.expected).toFixed(1));row.resultSource='bao5-rankings-api';row.resultUpdatedAt=new Date().toISOString();historyDirty=true;say(`${settledDate} 从 BAO5 已结算日榜回填实际得分 ${row.actualTotal}（第 ${row.rank} 名）`);}
      }
    } catch(error) { say(`${settledDate} BAO5 日榜暂不可用：${error.message}`); }
  }
  for(const row of runHistory){
    if(!settledDates.includes(row.dateKey)||Number.isFinite(row.actualTotal)||!row.players?.length)continue;
    try {
      const result=await api.get(`/api/rankings?mine=1&date=${encodeURIComponent(row.dateKey)}`);
      const mine=result.json?.mine?.day;
      if(result.ok&&mine?.settled===true&&Number(mine?.rank)>0&&Number.isFinite(Number(mine.score))){
        row.settled=true;row.actualTotal=Number(mine.score);row.rank=Number(mine.rank);row.rankTotal=Number(mine.total??0);row.scoreDelta=Number((row.actualTotal-row.expected).toFixed(1));row.resultSource='bao5-rankings-api';row.resultUpdatedAt=new Date().toISOString();historyDirty=true;
        say(`${row.dateKey} 从 BAO5 日榜回填实际得分 ${row.actualTotal}（第 ${row.rank} 名）`);continue;
      }
    } catch(error) { say(`${row.dateKey} BAO5 日榜暂不可用：${error.message}`); }
    const rowSlate=games.filter(g=>g.date===row.dateKey); if(!rowSlate.length||!rowSlate.every(g=>g.status===3))continue;
    try{
      const chosen=new Set(row.players.map(String)); let total=0,matched=0;
      for(const game of rowSlate){const id=game.gameId??game.id??game.game_id;if(!id)continue;const box=await api.getGameBoxscore(id);for(const side of [box.game?.homeTeam,box.game?.awayTeam])for(const p of side?.players??[]){if(!chosen.has(String(p.personId)))continue;const s=p.statistics??{};const points=Number(s.points),rebounds=Number(s.reboundsTotal??s.rebounds),assists=Number(s.assists),steals=Number(s.steals),blocks=Number(s.blocks),turnovers=Number(s.turnovers);if(![points,rebounds,assists,steals,blocks,turnovers].every(Number.isFinite))throw new Error(`官方 box score 缺少 ${p.personId} 的完整 Fantasy 统计字段`);total+=calcBao5Score({points,rebounds,assists,steals,blocks,turnovers});matched++;}}
      if(matched===row.players.length){row.settled=true;row.phase??=rowSlate.some(isPreseasonGame)?'preseason':'regular';row.actualTotal=Number(total.toFixed(1));row.scoreDelta=Number((row.actualTotal-row.expected).toFixed(1));row.resultSource='nba-official-boxscore';row.resultUpdatedAt=new Date().toISOString();historyDirty=true;say(`${row.dateKey} 自动回填实际得分 ${row.actualTotal}`);}
    }catch(e){say(`${row.dateKey} 官方赛果暂不可用：${e.message}`);}
  }
  if(historyDirty){
    const saveStartMs=Date.now();
    saveHistory(runHistory);
    say(`已写入模型历史（${((Date.now()-saveStartMs)/1000).toFixed(1)}s）`);
  }
  if(failures.length)throw new Error(`${failures.length} 个比赛日处理失败：${failures.join('；')}`);
  if(dailyRefresh){schedulerState.lastBaselineAt=new Date().toISOString();saveState(schedulerState);}
} catch(error) {
  var runError=error;
  say(`失败：${error.message}`);
  process.exitCode=1;
} finally {
  saveRunReport(runError?'failure':'success',runError??null,typeof topFiveStore!=='undefined'?topFiveStore:null);
  fs.appendFileSync(logFile,log.join('\n')+'\n','utf8');
  const endedAt=new Date();
  const hourKey=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'}).format(endedAt).replace(' ','T');
  const summary={hour:hourKey,at:endedAt.toISOString(),workflow:process.env.GITHUB_EVENT_NAME??'local',status:/^\[.*\] 失败：/.test(log.at(-1)??'')?'failure':'success',entries:log.length,summary:log.filter(x=>/失败|处理失败|提交更新|已确认 BAO5 阵容|回填实际得分|日榜回填|首发已确认|首发尚未|接口不可用|重新优化阵容|超过 BAO5 当日首场锁定线/.test(x)).map(x=>x.replace(/^\[[^\]]+\] /,'')),details:log};
  fs.appendFileSync(hourlyLogFile,JSON.stringify(summary)+'\n','utf8');
  writeJsonWithRetry(path.join(here,'run-report.txt'),log.join('\n')+'\n');
}
