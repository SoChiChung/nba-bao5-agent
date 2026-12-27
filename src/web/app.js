import { initFantasy } from './fantasy.js';

let state=null, selectedDate=null;
let lineupView='recommended';
const lineupStatusByDate=new Map();
let lineupStatusRequestSeq=0;
const playerConstraints={mustHave:[],notInclude:[]};
let constraintsApplied=false;
const $=id=>document.getElementById(id);
function applyTheme(){const mode=$('theme-mode')?.value??'light';const parts=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Shanghai',hour:'numeric',hour12:false}).formatToParts(new Date());const hour=Number(parts.find(part=>part.type==='hour')?.value??12);const dark=mode==='dark'||(mode==='auto'&&(hour>=19||hour<7));document.documentElement.dataset.theme=dark?'dark':'light';document.querySelector('meta[name="theme-color"]')?.setAttribute('content',dark?'#111111':'#F3EEE3');}
const savedTheme=localStorage.getItem('bao5-theme-mode');$('theme-mode').value=['auto','light','dark'].includes(savedTheme)?savedTheme:'light';$('theme-mode').onchange=()=>{localStorage.setItem('bao5-theme-mode',$('theme-mode').value);applyTheme();};applyTheme();setInterval(applyTheme,60000);
const defaultFontScale=window.matchMedia?.('(max-width: 780px)').matches?'normal':'large';
function applyFontScale(){
  const scale=$('font-scale')?.value??defaultFontScale;
  document.documentElement.dataset.fontScale=['compact','normal','large','xlarge'].includes(scale)?scale:defaultFontScale;
}
const savedFontScale=localStorage.getItem('bao5-font-scale');
if($('font-scale')){$('font-scale').value=['compact','normal','large','xlarge'].includes(savedFontScale)?savedFontScale:defaultFontScale;$('font-scale').onchange=()=>{localStorage.setItem('bao5-font-scale',$('font-scale').value);applyFontScale();scheduleDashboardFlow();scheduleLineupNameMarquees();};}
applyFontScale();
function initSplashIntro(){
  const splash=$('splash-screen');
  if(!splash){document.body.classList.remove('is-splashing');return;}
  let dismissed=false;
  const dismiss=()=>{
    if(dismissed)return;
    dismissed=true;
    splash.classList.add('is-leaving');
    document.body.classList.remove('is-splashing');
    document.body.classList.add('is-revealed');
    setTimeout(()=>splash.remove(),680);
  };
  const reduced=window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const timer=setTimeout(dismiss,reduced?260:1650);
  const skip=()=>{clearTimeout(timer);dismiss();};
  splash.addEventListener('click',skip,{once:true});
  $('splash-skip')?.addEventListener('click',e=>{e.stopPropagation();skip();},{once:true});
  window.addEventListener('keydown',e=>{if(e.key==='Escape')skip();},{once:true});
}
initSplashIntro();
const fmtDate=d=>{const x=new Date(`${d}T12:00:00Z`);return `${x.getUTCMonth()+1}/${x.getUTCDate()}`;};
function formatTimestamp(value){const date=new Date(value??'');return Number.isNaN(date.getTime())?'暂无':date.toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});}
function shortTimestamp(value){return formatTimestamp(value).replace(/^\d{4}[\/-]/,'');}
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
function slateLockMs(slate){
 if(!slate)return NaN;
 let deadline=Number(slate.lockedAt);
 if(!Number.isFinite(deadline)||deadline<1e12)deadline=Date.parse(slate.lockedAt??'');
 if(!Number.isFinite(deadline)&&Number.isFinite(Number(slate.startMs)))deadline=Number(slate.startMs)-15*60_000;
 return deadline;
}
function syncSelectedDate(data=state,preferredDateKey=null){
 const now=Date.now();
 const allSlates=data?.slates??[];
 // 只在尚未过 DDL 的有效比赛日中选择；若已过旧日期 DDL（如 12/01 已锁定），自动推进到下一比赛日（如 12/02）
 const unlocked=allSlates.filter(slate=>{const dl=slateLockMs(slate);return !Number.isFinite(dl)||dl>now;});
 const validPool=unlocked.length?unlocked:allSlates;
 if(!validPool.length){selectedDate=null;return null;}
 const targetKey=preferredDateKey??selectedDate;
 const matched=validPool.find(slate=>slate.dateKey===targetKey);
 if(matched){selectedDate=matched.dateKey;return matched;}
 selectedDate=validPool[0].dateKey;
 return validPool[0];
}
function updateDdlCountdown(){
 const container=$('ddl-countdown'),valueEl=$('ddl-countdown-value'),dateEl=$('ddl-countdown-date');
 if(!container||!valueEl||!dateEl)return;
 const now=Date.now();
 // 若用户挂着页面跨过了当前选中日期的 DDL，自动剔除已锁定日期并切到下一比赛日
 if(state?.slates?.length&&selectedDate){
  const currentSlate=state.slates.find(s=>s.dateKey===selectedDate);
  const currentDeadline=slateLockMs(currentSlate);
  if(Number.isFinite(currentDeadline)&&currentDeadline<=now){
   const remainingSlates=state.slates.filter(s=>{const dl=slateLockMs(s);return !Number.isFinite(dl)||dl>now;});
   if(remainingSlates.length){
    const oldDate=selectedDate;
    state={...state,slates:remainingSlates};
    syncSelectedDate(state);
    render();
    toast(`${fmtDate(oldDate)} 已过 DDL 锁定，已自动切换至 ${fmtDate(selectedDate)}`);
   }
  }
 }
 const next=(state?.slates??[]).map(slate=>({dateKey:slate.dateKey,deadline:slateLockMs(slate)})).filter(item=>Number.isFinite(item.deadline)&&item.deadline>now).sort((a,b)=>a.deadline-b.deadline)[0];
 if(!next){
  valueEl.textContent='暂无待锁定赛程';dateEl.textContent='';container.classList.remove('is-urgent');
  container.setAttribute('aria-label','暂无待锁定赛程');return;
 }
 const seconds=Math.floor((next.deadline-now)/1000),days=Math.floor(seconds/86400),hours=Math.floor(seconds%86400/3600),minutes=Math.floor(seconds%3600/60),remaining=seconds%60;
 valueEl.textContent=`${days?`${days}天 `:''}${String(hours).padStart(2,'0')}:${String(minutes).padStart(2,'0')}:${String(remaining).padStart(2,'0')}`;
 const time=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(next.deadline));
 dateEl.textContent=`· ${fmtDate(next.dateKey)} ${time}`;
 container.classList.toggle('is-urgent',next.deadline-now<=60*60_000);
 container.setAttribute('aria-label',`距离下一个 DDL 还有 ${valueEl.textContent}，${fmtDate(next.dateKey)} 北京时间 ${time}`);
}
initFantasy();
const teamNames={ATL:'老鹰',BOS:'凯尔特人',BKN:'篮网',CHA:'黄蜂',CHI:'公牛',CLE:'骑士',DAL:'独行侠',DEN:'掘金',DET:'活塞',GSW:'勇士',HOU:'火箭',IND:'步行者',LAC:'快船',LAL:'湖人',MEM:'灰熊',MIA:'热火',MIL:'雄鹿',MIN:'森林狼',NOP:'鹈鹕',NYK:'尼克斯',OKC:'雷霆',ORL:'魔术',PHI:'76人',PHX:'太阳',POR:'开拓者',SAC:'国王',SAS:'马刺',TOR:'猛龙',UTA:'爵士',WAS:'奇才'};
function team(t){return teamNames[t]??t;}
function toast(s){const el=$('toast');el.textContent=s;el.classList.add('show');setTimeout(()=>el.classList.remove('show'),2600);}
async function readJsonSafe(response){
  const text=await response.text();
  try{return JSON.parse(text);}
  catch{
    const hint=response.status===413?'响应体超出平台限制':response.status===504?'云端计算超时，请稍后重试':`服务返回非 JSON 响应（HTTP ${response.status}）`;
    throw new Error(hint);
  }
}
let manualActionSeq=0;
let bgRefreshController=null;
function cancelBackgroundRefresh(){
  if(refreshPollTimer){clearTimeout(refreshPollTimer);refreshPollTimer=null;}
  refreshPollAttempts=0;
  if(bgRefreshController){bgRefreshController.abort();bgRefreshController=null;}
}
async function load(refresh=false){
  const actionId=++manualActionSeq;
  if(refresh)cancelBackgroundRefresh();
  $('loading').classList.remove('hidden');$('dashboard').classList.add('hidden');
  $('live-state').textContent='正在同步比赛数据';$('live-detail').textContent='安全读取球员库、赛程和本地统计';
  try{
    const r=await fetch(`/api/dashboard${refresh?`?refresh=1&_t=${Date.now()}`:`?_t=${Date.now()}`}`,{cache:'no-store'});
    const d=await readJsonSafe(r);
    if(!r.ok)throw new Error(d.error);
    if(actionId!==manualActionSeq)return;
    state=d;
    syncSelectedDate(d);
    render();
    $('live-state').textContent='数据已同步';
    $('live-detail').textContent=`${d.live.players} 名球员 · ${d.live.games} 场赛程`;
    loadAutomationLog();
    applyRefreshBanner(d);
  }catch(e){
    if(actionId!==manualActionSeq)return;
    $('live-state').textContent='数据读取失败';$('live-detail').textContent=e.message;toast(e.message);
  }finally{
    $('loading').classList.add('hidden');$('dashboard').classList.remove('hidden');
    scheduleDashboardFlow();scheduleLineupNameMarquees();
  }
}

// 后台刷新 / 重新计算进度条：先快后慢指数缓动（渐近停在 95%，不停在 99%），
// 完成时切为 100% 绿色，并让百分比轻微弹跳后淡出收起。
const PROGRESS_MAX_PENDING = 95;
const PROGRESS_TAU_MS = 4500;
let refreshPollTimer = null;
let refreshPollAttempts = 0;
let progressRafId = null;
let progressHideTimer = null;
let progressFadeTimer = null;
let progressStartedAt = 0;
let progressValue = 0;
let progressActive = false;

function renderProgressVisual(value){
  const clamped=Math.max(0,Math.min(100,value));
  const rounded=Math.round(clamped);
  const fill=$('refresh-progress-fill'),pct=$('refresh-banner-pct'),track=$('refresh-progress-track');
  if(fill)fill.style.width=`${clamped.toFixed(1)}%`;
  if(pct)pct.textContent=`${rounded}%`;
  if(track)track.setAttribute('aria-valuenow',String(rounded));
}
function stopProgressTimers(){
  if(progressRafId){cancelAnimationFrame(progressRafId);progressRafId=null;}
  if(progressHideTimer){clearTimeout(progressHideTimer);progressHideTimer=null;}
  if(progressFadeTimer){clearTimeout(progressFadeTimer);progressFadeTimer=null;}
}
function startProgressBanner({title,detail,initialElapsedMs=0}){
  const banner=$('refresh-banner');
  if(!banner)return;
  stopProgressTimers();
  banner.classList.remove('hidden','is-done','is-fading');
  const icon=$('refresh-banner-icon');
  if(icon)icon.innerHTML='<div class="loader"></div>';
  const pct=$('refresh-banner-pct');
  if(pct)pct.classList.remove('is-pop');
  $('refresh-banner-title').textContent=title;
  $('refresh-banner-detail').textContent=detail;
  const now=performance.now();
  const safeElapsed=Math.max(0,Number(initialElapsedMs)||0);
  if(!progressActive){
    progressActive=true;
    progressStartedAt=now-safeElapsed;
    progressValue=0;
  }else if(safeElapsed>now-progressStartedAt){
    progressStartedAt=now-safeElapsed;
  }
  const tick=()=>{
    if(!progressActive)return;
    const elapsed=Math.max(0,performance.now()-progressStartedAt);
    // 先快后慢指数缓动：永不卡在 99%，柔和逼近 95% 等待完成
    const target=PROGRESS_MAX_PENDING*(1-Math.exp(-elapsed/PROGRESS_TAU_MS));
    progressValue=Math.max(progressValue,Math.min(PROGRESS_MAX_PENDING,target));
    renderProgressVisual(progressValue);
    progressRafId=requestAnimationFrame(tick);
  };
  progressRafId=requestAnimationFrame(tick);
}
function completeProgressBanner(title='计算完成，已更新最新数据',detail='已同步最新球员数据与推荐阵容'){
  const banner=$('refresh-banner');
  if(!banner||banner.classList.contains('hidden'))return;
  stopProgressTimers();
  progressActive=false;
  progressValue=100;
  banner.classList.remove('is-fading');
  banner.classList.add('is-done');
  const icon=$('refresh-banner-icon');
  if(icon)icon.innerHTML='<span class="refresh-banner-check">✓</span>';
  $('refresh-banner-title').textContent=title;
  $('refresh-banner-detail').textContent=detail;
  renderProgressVisual(100);
  const pct=$('refresh-banner-pct');
  if(pct){
    pct.classList.remove('is-pop');
    void pct.offsetWidth;
    pct.classList.add('is-pop');
  }
  progressFadeTimer=setTimeout(()=>{banner.classList.add('is-fading');},1250);
  progressHideTimer=setTimeout(()=>{
    banner.classList.add('hidden');
    banner.classList.remove('is-done','is-fading');
    progressValue=0;
  },1620);
}
function hideProgressBannerImmediate(){
  const banner=$('refresh-banner');
  stopProgressTimers();
  progressActive=false;
  progressValue=0;
  if(banner)banner.classList.add('hidden'),banner.classList.remove('is-done','is-fading');
}

function applyRefreshBanner(d){
  const banner=$('refresh-banner');
  if(!banner)return;
  if(!d?.refreshing&&!d?.needsClientRefresh){
    cancelBackgroundRefresh();
    if(progressActive)completeProgressBanner();
    else hideProgressBannerImmediate();
    return;
  }
  const ageMs=Number(d.snapshotAgeMs??0);
  // 快照超过 30 分钟要明确警示，避免用户误以为看到的是实时数据
  const ageMinutes=ageMs>0?Math.round(ageMs/60000):0;
  const ageText=ageMs>0
    ?(ageMinutes>=30?`快照已过期（${ageMinutes} 分钟前）`:ageMinutes>=1?`快照生成于 ${ageMinutes} 分钟前`:'快照刚刚生成')
    :'快照正在同步';
  const stale=ageMinutes>=30;
  startProgressBanner({
    title:stale?'数据较旧，正在重新计算':'正在后台刷新数据',
    detail:stale
      ?`当前展示的是 ${ageMinutes} 分钟前的缓存数据，正在实时拉取最新赛程与伤病重算`
      :`当前展示缓存快照（${ageText}），全量计算完成后自动更新`,
    initialElapsedMs:Number(d.estimatedRefreshMs??0),
  });
  triggerBackgroundRefresh();
}
function triggerBackgroundRefresh(){
  if(bgRefreshController||refreshPollTimer)return;
  const startSeq=manualActionSeq;
  const runRefresh=async()=>{
    refreshPollTimer=null;
    if(startSeq!==manualActionSeq)return;
    refreshPollAttempts+=1;
    const controller=new AbortController();
    bgRefreshController=controller;
    try{
      // 直接发起带 ?refresh=1 的完整请求，保证 Vercel Serverless 在重算完成前不会冻结实例，也不会在多实例间反复读到旧快照
      const r=await fetch(`/api/dashboard?refresh=1&_t=${Date.now()}`,{cache:'no-store',signal:controller.signal});
      const d=await readJsonSafe(r);
      if(!r.ok)throw new Error(d.error??`HTTP ${r.status}`);
      if(controller.signal.aborted||startSeq!==manualActionSeq)return;
      bgRefreshController=null;
      lineupStatusByDate.clear();
      state=d;
      syncSelectedDate(d);
      render();
      $('live-state').textContent='数据已同步';
      $('live-detail').textContent=`${d.live.players} 名球员 · ${d.live.games} 场赛程`;
      completeProgressBanner('计算完成，已更新最新数据',`已同步 ${fmtDate(selectedDate??d.slates?.[0]?.dateKey??'')} 最新赛程、伤病与推荐阵容`);
    }catch(err){
      if(controller.signal.aborted||startSeq!==manualActionSeq)return;
      bgRefreshController=null;
      if(refreshPollAttempts<2){
        refreshPollTimer=setTimeout(runRefresh,2000);
        return;
      }
      refreshPollAttempts=0;
      hideProgressBannerImmediate();
      toast(`后台实时重算暂未完成（${err.message??'网络波动'}），可点击右上角 ↻ 手动重试`);
    }
  };
  refreshPollTimer=setTimeout(runRefresh,120);
}
async function loadAutomationLog(){const el=$('automation-log');if(!el)return;try{const r=await fetch('/api/automation-log');const d=await r.json();el.innerHTML=(d.runs??[]).slice(0,5).map(run=>`<details class="history-day"><summary><span><b>${new Date(run.startedAt).toLocaleString('zh-CN',{hour12:false})}</b> · ${run.event==='schedule'?'定时运行':run.event==='workflow_dispatch'?'手动运行':'本地运行'}</span><small>${run.status==='success'?'完成':'失败'} · ${run.processedDates?.length??0} 个日期 <i>⌄</i></small></summary><div class="history-day-body"><p>${run.summary}</p><p>${run.learning?`前五选人学习：${run.learning}`:'本次无新增学习样本'}</p><p>赛果回填：${run.settledDates?.join('、')||'无'} · 前五阵容：${(run.topFiveDates??[]).map(x=>`${x.dateKey} ${x.lineups}/5`).join('、')||'无'}</p>${run.messages?.map(x=>`<p>${x}</p>`).join('')??''}</div></details>`).join('')||'<div class="empty-state">暂无自动运行记录。</div>';}catch{el.innerHTML='<div class="empty-state">自动更新日志暂时不可用。</div>';}}

function submittedPlayerCard(id,index,player){
 if(player)return playerCard(player,index);
 const number=String(index+1).padStart(2,'0'),safeId=escapeHtml(id);
 return '<div class="player-card submitted-unknown-player" data-player="'+safeId+'"><span class="rank">'+number+'</span><div class="player-ident"><span class="avatar"></span><div style="min-width:0"><div class="player-name">球员 '+safeId+'</div><div class="player-sub">每日一阵账号已提交 · 点击查看近期表现</div></div></div><div class="mini-stat"><small>对手</small><b>—</b></div><div class="mini-stat"><small>健康状态</small><b>—</b></div><div class="mini-stat energy-stat"><small>能量</small><b>—</b></div><div class="mini-stat highlight"><small>预计分</small><b>—</b></div><span class="reason-arrow">›</span></div>';
}
function renderLineupView(slate){
 if(!slate)return;
 updateDdlCountdown();
 const submitted=lineupView==='submitted';
 document.querySelectorAll('[data-lineup-view]').forEach(tab=>{const active=tab.dataset.lineupView===lineupView;tab.classList.toggle('active',active);tab.setAttribute('aria-selected',String(active));});
 $('lineup-view-title').textContent=submitted?'每日一阵已提交阵容':'今日推荐阵容';$('lineup-view-mode').textContent=submitted?'DAILY ACCOUNT':'MODEL PICK';$('data-notices').classList.toggle('hidden',submitted);
 $('lineup-score-label').textContent=submitted?'已提交阵容预计分':'模型预期总分';$('lineup-score-description').textContent=submitted?'按当前球员数据估算':`按游戏官方计分公式${slate.diversification?.enabled?` · ${slate.diversification.slateGames} 场比赛，每场最多 ${slate.diversification.maxPerGame} 人`:''}`;
 $('lineup-list').setAttribute('aria-labelledby',submitted?'lineup-tab-submitted':'lineup-tab-recommended');
 const recommendation=slate.recommendationUnavailable?null:slate.lineup;
 const showPlaceholder=message=>{
  $('formation').textContent=submitted?'—':slate.recommendationUnavailable?'阵容不可行':'—';
  const energyCap=submitted?150:Number(recommendation?.energyCap||$('lineup-budget').value||150);
  $('total-score').textContent='—';$('energy-used').innerHTML=`—<i> / ${energyCap}</i>`;$('remaining-energy').textContent='—';$('efficient-lineup').innerHTML='';$('shape').textContent='—';
  $('lineup-list').innerHTML='<div class="empty-state">'+message+'</div>';
  scheduleLineupNameMarquees();
 };
 if(!submitted){
  if(!recommendation?.players?.length){showPlaceholder('当前约束下没有满足阵型和能量限制的推荐阵容。');return;}
  $('formation').textContent=recommendation.formation??'阵容可行';
  $('total-score').textContent=recommendation.expected??'—';
  const energyCap=Number(recommendation.energyCap??150);
  $('energy-used').innerHTML=(recommendation.energy??'—')+`<i> / ${energyCap}</i>`;
  $('remaining-energy').textContent=Number.isFinite(Number(recommendation.energy))?'剩余 '+(energyCap-Number(recommendation.energy))+' 能量':'—';
  $('efficient-lineup').innerHTML=slate.efficientLineup?'节能方案：'+slate.efficientLineup.expected+' 分 · 能量 '+slate.efficientLineup.energy+'/135（比满能量方案少用 '+(recommendation.energy-slate.efficientLineup.energy)+'）':'';
  $('shape').textContent=recommendation.players.filter(player=>player.position==='front').length+' 前 · '+recommendation.players.filter(player=>player.position==='back').length+' 后';
  $('lineup-list').innerHTML=recommendation.players.map((player,index)=>playerCard(player,index)).join('');scheduleLineupNameMarquees();
  return;
 }
 $('efficient-lineup').innerHTML='';
 const entry=lineupStatusByDate.get(slate.dateKey);
 if(!entry||entry.loading){showPlaceholder('正在查询该日期已提交到每日一阵的阵容…');return;}
 if(entry.error){showPlaceholder('暂时无法读取已提交阵容，请查看下方状态并重试。');return;}
 if(!entry.exists){showPlaceholder('该日期还没有提交到每日一阵的阵容。');$('formation').textContent='未提交';return;}
 const ids=(entry.playerIds??[]).map(String);
 const playerMap=new Map([...(slate.players??[]),...(recommendation?.players??[])].map(player=>[String(player.id),player]));
 const players=ids.map(id=>playerMap.get(id)??null),complete=players.length===5&&players.every(Boolean);
 const energyValues=players.map(player=>Number(player?.energy)),energyKnown=complete&&energyValues.every(Number.isFinite);
 const scoreValues=players.map(player=>Number(player?.projected)),scoreKnown=complete&&scoreValues.every(Number.isFinite);
 const positionsKnown=complete&&players.every(player=>['front','back'].includes(player.position));
 const front=positionsKnown?players.filter(player=>player.position==='front').length:null;
 const back=positionsKnown?players.filter(player=>player.position==='back').length:null;
 $('formation').textContent=positionsKnown?front+'前'+back+'后':'—';
 $('total-score').textContent=scoreKnown?Number(scoreValues.reduce((sum,value)=>sum+value,0).toFixed(1)):'—';
 const totalEnergy=energyKnown?energyValues.reduce((sum,value)=>sum+value,0):null;
 $('energy-used').innerHTML=(totalEnergy!=null?totalEnergy:'—')+'<i> / 150</i>';
 $('remaining-energy').textContent=totalEnergy==null?'—':totalEnergy>150?`超出 ${totalEnergy-150} 能量 · 锁价生效`:`剩余 ${150-totalEnergy} 能量`;
 $('shape').textContent=positionsKnown?front+' 前 · '+back+' 后':'—';
  $('lineup-list').innerHTML=ids.map((id,index)=>submittedPlayerCard(id,index,players[index])).join('')||'<div class="empty-state">每日一阵暂无已提交阵容。</div>';scheduleLineupNameMarquees();
}
function computeLineupComparison(slate,entry){
 if(!slate||!entry||entry.loading||entry.error||!entry.exists||slate.recommendationUnavailable||!slate.lineup?.players?.length)return null;
 const ids=(entry.playerIds??[]).map(String);
 if(ids.length!==5)return null;
 const modelPlayers=slate.lineup.players;
 const modelIds=modelPlayers.map(player=>String(player.id));
 const same=[...ids].sort().every((id,index)=>id===[...modelIds].sort()[index]);
 const playerMap=new Map([...(slate.players??[]),...modelPlayers].map(player=>[String(player.id),player]));
 const resolved=ids.map(id=>playerMap.get(id)??null);
 const missingIds=ids.filter((_,index)=>!resolved[index]);
 const incomplete=missingIds.length>0;
 const known=resolved.filter(Boolean);
 const submittedExpected=Number(known.reduce((sum,player)=>sum+Number(player.projected||0),0).toFixed(1));
 const submittedEnergy=known.reduce((sum,player)=>sum+Number(player.energy||0),0);
 const modelExpected=Number(slate.lineup.expected??modelPlayers.reduce((sum,player)=>sum+Number(player.projected||0),0));
 const modelEnergy=Number(slate.lineup.energy??modelPlayers.reduce((sum,player)=>sum+Number(player.energy||0),0));
 const overCap=Math.max(0,submittedEnergy-150);
 const priceLockedBonus=!incomplete&&overCap>0;
 const delta=Number((modelExpected-submittedExpected).toFixed(1));
 const lockedAt=Number(slate.lockedAt);
 const minsToLock=Number.isFinite(lockedAt)?(lockedAt-Date.now())/60_000:null;
 const inPreDdlWindow=minsToLock==null?true:(minsToLock>0&&minsToLock<=65);
 const warnings=[];
 for(const player of known){
  const name=player.name??player.englishName??String(player.id);
  if(player.injury?.hardExclude)warnings.push(`${name}（${player.injury.label??'缺阵'}）`);
  else if(player.noCurrentSeasonMinutes)warnings.push(`${name}（本季零出场）`);
 }
 if(incomplete)warnings.push(`有 ${missingIds.length} 人不在当日候选池`);
 let action='replace';
 if(same)action='same';
 else if(!incomplete&&modelExpected<=submittedExpected)action='keep';
 else if(!incomplete&&priceLockedBonus&&!inPreDdlWindow&&minsToLock!=null&&minsToLock>65)action='defer-price-lock';
 return {same,action,priceLockedBonus,overCap,submittedExpected,submittedEnergy,modelExpected,modelEnergy,delta,incomplete,warnings,inPreDdlWindow,minsToLock:minsToLock==null?null:Math.round(minsToLock)};
}
function renderLineupCompareBanner(slate){
 const banner=$('lineup-compare-banner');
 if(!banner)return;
 const entry=slate?lineupStatusByDate.get(slate.dateKey):null;
 const cmp=computeLineupComparison(slate,entry);
 if(!cmp||cmp.same){banner.classList.add('hidden');banner.innerHTML='';return;}
 const modeClass=cmp.action==='keep'?'is-keep':cmp.action==='defer-price-lock'?'is-defer':'is-replace';
 const badgeText=cmp.action==='keep'?'建议不动 · 保留已提交':cmp.action==='defer-price-lock'?'锁价保护 · DDL 前 1 小时裁决':'建议换阵 · 今日推荐更高';
 const lockPill=cmp.priceLockedBonus?`<span class="compare-lock-pill">锁价红利 +${cmp.overCap} 能量</span>`:'';
 const deltaText=cmp.delta>0?`今日高 +${cmp.delta.toFixed(1)} 分`:cmp.delta<0?`已提交高 +${Math.abs(cmp.delta).toFixed(1)} 分`:'预计分持平';
 const hint=cmp.action==='keep'
  ?`按最新伤病与盘口重算，已提交阵容预计分不低于今日模型，继续保留更划算${cmp.priceLockedBonus?'，且保住周一调价前的超额身价':''}。`
  :cmp.action==='defer-price-lock'
   ?`今日模型暂高出 +${cmp.delta.toFixed(1)} 分，但已提交阵容当前享 +${cmp.overCap} 锁价红利；距 DDL 还有 ${cmp.minsToLock} 分钟，自动流程会在 DDL 前 1 小时拿到最新伤病后再决定是否同步替换。`
   :`按最新数据重算，今日模型推荐高出 +${cmp.delta.toFixed(1)} 分，建议同步到「每日一阵」覆盖原阵容。`;
 const warnHtml=cmp.warnings.length?`<div class="compare-warning">⚠ 原阵容关注：${escapeHtml(cmp.warnings.join('、'))}</div>`:'';
 banner.className=`lineup-compare-banner ${modeClass}`;
 banner.innerHTML=`<div class="compare-head"><div class="compare-badges"><span class="compare-badge">${badgeText}</span>${lockPill}</div><span class="compare-delta">${deltaText}</span></div><div class="compare-scores"><div><small>已提交阵容（最新重算）</small><b>${cmp.submittedExpected.toFixed(1)} 分</b><span>实时能量 ${cmp.submittedEnergy}/150</span></div><i class="compare-vs">VS</i><div><small>今日模型新选</small><b>${cmp.modelExpected.toFixed(1)} 分</b><span>能量 ${cmp.modelEnergy}/150</span></div></div><p class="compare-note">${escapeHtml(hint)}</p>${warnHtml}`;
}
function renderLineupSyncStatus(slate){
 const button=$('submit-lineup'),box=$('lineup-sync-status'),label=$('lineup-sync-status-text'),retry=$('retry-lineup-status');
 box.className='lineup-sync-status';retry.hidden=true;button.disabled=false;button.innerHTML='同步到每日一阵账号 <span>→</span>';
 renderLineupCompareBanner(slate);
 if(!slate||slate.recommendationUnavailable||!slate.lineup?.players||slate.lineup.players.length!==5){box.classList.add('is-empty');label.textContent='当前没有可提交的完整阵容';button.disabled=true;return;}
 const entry=lineupStatusByDate.get(slate.dateKey);
 if(!entry||entry.loading){box.classList.add('is-loading');label.textContent='正在查询每日一阵阵容…';button.disabled=true;return;}
 if(entry.error){box.classList.add('is-error');label.textContent='暂时无法确认账号阵容，当前一致状态未知。';retry.hidden=false;return;}
 if(!entry.exists){box.classList.add('is-empty');label.textContent='每日一阵尚未提交当日阵容';return;}
 const cmp=computeLineupComparison(slate,entry);
 if(cmp?.same){box.classList.add('is-synced');label.textContent='当前推荐阵容与每日一阵一致，无需重复提交';button.disabled=true;button.innerHTML='已同步到每日一阵 <span>✓</span>';return;}
 if(cmp?.action==='keep'){
  box.classList.add('is-synced');
  label.textContent=`已提交阵容最新预计 ${cmp.submittedExpected} 分 ≥ 今日模型 ${cmp.modelExpected} 分${cmp.priceLockedBonus?`（锁价 +${cmp.overCap}）`:''}，建议不要动`;
  button.innerHTML='仍要覆盖为今日推荐 <span>→</span>';
  return;
 }
 if(cmp?.action==='defer-price-lock'){
  box.classList.add('is-mismatch');
  label.textContent=`已提交阵容享 +${cmp.overCap} 锁价红利，将在 DDL 前 1 小时自动做最终比对`;
  button.innerHTML='手动提前覆盖为今日推荐 <span>→</span>';
  return;
 }
 box.classList.add('is-mismatch');label.textContent=cmp?`今日推荐最新预计 ${cmp.modelExpected} 分高出已提交阵容 +${cmp.delta} 分，建议同步替换`:'当前推荐阵容与每日一阵不一致，账号中已有其他阵容';
}
async function refreshLineupStatus(dateKey=selectedDate,{force=false}={}){
 if(!dateKey)return;
 const previous=lineupStatusByDate.get(dateKey);
 if(previous?.loading||(previous&&!force))return;
 const requestId=++lineupStatusRequestSeq;
 lineupStatusByDate.set(dateKey,{dateKey,loading:true,requestId});
 if(dateKey===selectedDate){const slate=state?.slates.find(slate=>slate.dateKey===dateKey);renderLineupSyncStatus(slate);if(slate)renderLineupView(slate);}
 try{
  const response=await fetch('/api/lineup-status?date='+encodeURIComponent(dateKey));
  const result=await response.json();
  if(!response.ok)throw new Error(result.error??'阵容查询失败');
  if(result.dateKey!==dateKey||!Array.isArray(result.playerIds))throw new Error('阵容查询结果无效');
  if(lineupStatusByDate.get(dateKey)?.requestId!==requestId)return;
  lineupStatusByDate.set(dateKey,{dateKey,exists:result.exists===true,playerIds:result.playerIds});
 }catch{
  if(lineupStatusByDate.get(dateKey)?.requestId!==requestId)return;
  lineupStatusByDate.set(dateKey,{dateKey,error:true});
 }
 if(dateKey===selectedDate){const slate=state?.slates.find(slate=>slate.dateKey===dateKey);renderLineupSyncStatus(slate);if(slate)renderLineupView(slate);}
}
let gamesViewExpanded=false,gamesMarqueePaused=false,activeGameFilterKey='';
function teamLogoUrl(code){
 const c=String(code??'').trim().toUpperCase();
 return /^[A-Z]{2,4}$/.test(c)?`/api/team-logo?team=${encodeURIComponent(c)}`:'';
}
function renderGamesCarousel(games){
 const list=games??[];
 const countEl=$('games-count-pill');
 if(countEl)countEl.innerHTML=`<i></i><b>${list.length} 场对决</b>`;
 if(!list.length)return '<div class="empty-state">暂无比赛</div>';
 const cardHtml=(g,idx)=>{
  const awayLogo=teamLogoUrl(g.away),homeLogo=teamLogoUrl(g.home);
  const totalNum=Number(g.oddsTotal);
  const isHot=Number.isFinite(totalNum)&&totalNum>=232;
  const tagText=isHot?'高总分 🔥':(g.label||'常规赛');
  const timeText=String(g.statusText??g.time??'').trim();
  const key=`${g.away??''}@${g.home??''}`;
  const isActive=activeGameFilterKey===key;
  return `<button type="button" class="game-row is-logo-card ${isHot?'is-hot-slate':''} ${isActive?'is-selected':''}" data-away="${escapeHtml(g.away??'')}" data-home="${escapeHtml(g.home??'')}" data-game-key="${escapeHtml(key)}" title="点击按 ${escapeHtml(team(g.away))} / ${escapeHtml(team(g.home))} 筛选下方候选球员池">
   <div class="game-card-top">
    <span class="game-time-chip">${escapeHtml(timeText?`${timeText} ET`:'赛程待定')}</span>
    <span class="game-tag-chip ${isHot?'is-hot':''}">${escapeHtml(tagText)}</span>
   </div>
   <div class="game-matchup-teams">
    <span class="game-team-side is-away">
     <span class="team-logo-ring">${awayLogo?`<img class="team-logo" src="${awayLogo}" alt="${escapeHtml(team(g.away))}" loading="lazy" onerror="this.style.display='none'">`:`<em>${escapeHtml(String(g.away??'').slice(0,3))}</em>`}</span>
     <b>${escapeHtml(team(g.away))}</b>
    </span>
    <span class="game-vs-center" aria-hidden="true"><i></i><span class="game-vs-at">VS</span><i></i></span>
    <span class="game-team-side is-home">
     <span class="team-logo-ring">${homeLogo?`<img class="team-logo" src="${homeLogo}" alt="${escapeHtml(team(g.home))}" loading="lazy" onerror="this.style.display='none'">`:`<em>${escapeHtml(String(g.home??'').slice(0,3))}</em>`}</span>
     <b>${escapeHtml(team(g.home))}</b>
    </span>
   </div>
   <div class="game-lines">
    <span class="${g.oddsTotal==null?'is-pending':''}"><small>总分 O/U</small><b>${escapeHtml(g.oddsTotal??'待开盘')}</b></span>
    <span class="${g.spreadText==null?'is-pending':''}"><small>让分</small><b>${escapeHtml(g.spreadText??'待开盘')}</b></span>
   </div>
  </button>`;
 };
 const isMarquee=list.length>2&&!gamesViewExpanded;
 const ctrlBar=list.length>2?`<div class="games-stage-bar">
  <span class="games-stage-hint">${isMarquee?'右→左自动轮播 · 点击卡片筛选球员':`已展开全部 ${list.length} 场 · 点击卡片筛选球员`}</span>
  <div class="games-stage-ctrls">
   ${isMarquee?`<button type="button" class="games-ctrl-btn" data-games-action="toggle-pause" aria-pressed="${gamesMarqueePaused}">${gamesMarqueePaused?'▶ 继续':'⏸ 暂停'}</button>`:''}
   <button type="button" class="games-ctrl-btn is-accent" data-games-action="toggle-expand" aria-expanded="${gamesViewExpanded}">${gamesViewExpanded?'收起轮播':'展开全部'}</button>
  </div>
 </div>`:`<div class="games-stage-bar"><span class="games-stage-hint">共 ${list.length} 场对决 · 点击卡片筛选球员</span></div>`;
 if(!isMarquee){
  return `${ctrlBar}<div class="games-static-grid ${gamesViewExpanded?'is-expanded':''}">${list.map(cardHtml).join('')}</div>`;
 }
 const dur=Math.max(18,list.length*4.4).toFixed(1);
 const cards=list.map(cardHtml).join('');
 return `${ctrlBar}<div class="games-marquee-viewport ${gamesMarqueePaused?'is-paused':''}" aria-label="今日比赛盘口右到左轮播">
  <div class="games-marquee-track" style="--marquee-dur:${dur}s">${cards}${cards}</div>
 </div>`;
}
function render(){if(!state)return;$('account-name').textContent=state.account?.displayName??'BAO5';const accountAvatar=$('account-avatar');if(state.account?.avatar){accountAvatar.innerHTML=`<img src="${state.account.avatar}" alt="账号头像">`;accountAvatar.classList.add('has-avatar');}const slate=syncSelectedDate(state);renderTabs();renderPreferences();if(!slate){$('selected-date').textContent='—';$('slate-meta').textContent='暂无未锁定比赛日';$('lineup-list').innerHTML='<div class="empty-state">当前暂无待锁定的未来比赛日。</div>';renderHistory();return;}renderConstraintOptions(slate);renderDataNotices(slate);renderDataFreshness();renderLineupSyncStatus(slate);if(!lineupStatusByDate.has(slate.dateKey))refreshLineupStatus(slate.dateKey);$('selected-date').textContent=selectedDate;$('slate-meta').textContent=`${slate.games.length} 场比赛 · ${slate.candidates} 名候选`;renderLineupView(slate);$('confidence-text').textContent=slate.injuryMeta.available?'官方伤病报告已接入':'官方报告暂不可用 · 聚合伤病采用保守筛选';$('games-list').innerHTML=renderGamesCarousel(slate.games);const oddsReady=Boolean(state.sources?.odds?.publicFixtures||state.sources?.odds?.fetchedAt);const injReady=Boolean(state.sources?.injuries?.available);const defReady=Boolean(state.sources?.defense?.season);const oddsVal=state.sources?.odds?.publicFixtures?`${state.sources.odds.publicFixtures} 场实时`:`${state.sources?.odds?.monthlyRemaining??'—'} 余量`;const healthOk=[oddsReady,injReady,defReady].filter(Boolean).length;const healthEl=$('source-health-badge');if(healthEl)healthEl.textContent=`${healthOk}/3`;$('source-list').innerHTML=`<div class="source-tile ${oddsReady?'is-ok':'is-warn'}"><span class="source-tile-head"><i></i>盘口赔率</span><b>${escapeHtml(oddsVal)}</b><small>${escapeHtml(state.sources?.odds?.publicSourceLabel??(state.sources?.odds?.live?'实时直连':'快照模式'))}</small></div><div class="source-tile ${injReady?'is-ok':'is-warn'}"><span class="source-tile-head"><i></i>伤病报告</span><b>${injReady?'官方实时':'聚合兜底'}</b><small>${injReady?'NBA 官方源':'保守筛选'}</small></div><div class="source-tile ${defReady?'is-ok':'is-warn'}"><span class="source-tile-head"><i></i>位置对位</span><b>${escapeHtml(state.sources?.defense?.season??'—')}</b><small>防守失分库</small></div>`;$('thinking').innerHTML=renderThinkingPanel(slate);renderTop20(slate);renderValueTop10(slate);renderHot5Forecast(slate);renderTable(slate);renderHistory();$('updated-at').textContent=new Date(state.live.fetchedAt).toLocaleString('zh-CN',{hour12:false});scheduleDashboardFlow();scheduleLineupNameMarquees();}

function updateWeightTotal(){const keys=['recent','history','matchup','odds','crowd'];const total=keys.reduce((n,k)=>n+Number($(`weight-${k}`).value),0);$('weight-total').textContent=`合计 ${total}%${total>100?' · 已超出上限':''}`;$('weight-total').classList.toggle('weight-error',total>100);return total;}
function setWeightValue(key,value){const bounded=Math.max(0,Math.min(100,Math.round(Number(value)||0)));$(`weight-${key}`).value=bounded;$(`weight-${key}-number`).value=bounded;$(`weight-${key}-value`).textContent=`${bounded}%`;updateWeightTotal();$('model-mode').value='custom';markModelPending(true);}
function renderLeagueCards(leagues){
 const list=leagues??[];
 const badge=$('league-count-badge');
 if(badge)badge.textContent=String(list.length);
 if(!list.length)return '<div class="empty-state">暂无加入的联赛数据</div>';
 return list.map(l=>{
  const dayRank=l.dailyStanding?.rank;
  const weekRank=l.weeklyStanding?.rank;
  const seasonRank=Number(l.myStanding?.rank);
  const memberTotal=Number(l.myStanding?.of??l.memberCount);
  const seasonScore=l.myStanding?.score;
  const hasPct=Number.isFinite(seasonRank)&&seasonRank>0&&Number.isFinite(memberTotal)&&memberTotal>0;
  const topPct=hasPct?Math.max(1,Math.min(100,Math.round((seasonRank/memberTotal)*100))):null;
  const fillPct=hasPct?Math.max(8,Math.min(100,Math.round(((memberTotal-seasonRank+1)/memberTotal)*100))):0;
  const isElite=topPct!=null&&topPct<=15;
  return `<div class="league-v2-card ${isElite?'is-elite':''}">
   <div class="league-v2-head">
    <div class="league-v2-name"><i>🏆</i><b>${escapeHtml(l.name??'联赛')}</b></div>
    <span class="league-v2-score">${seasonScore!=null?`${escapeHtml(seasonScore)} 分`:'—'}</span>
   </div>
   <div class="league-kpi-grid">
    <div class="league-kpi"><small>日榜</small><strong>${dayRank!=null?`#${escapeHtml(dayRank)}`:'—'}</strong></div>
    <div class="league-kpi"><small>周榜</small><strong>${weekRank!=null?`#${escapeHtml(weekRank)}`:'—'}</strong></div>
    <div class="league-kpi is-season"><small>赛季</small><strong>${hasPct?`#${seasonRank}<i>/${memberTotal}</i>`:'—'}</strong></div>
   </div>
   ${hasPct?`<div class="league-progress-wrap"><div class="league-progress-bar"><i style="width:${fillPct}%"></i></div><span class="league-pct-tag ${isElite?'is-elite':''}">前 ${topPct}%</span></div>`:''}
  </div>`;
 }).join('');
}
function renderPreferences(){const mode=$('model-mode');if(!mode)return;mode.value=['auto','lowRisk','highRisk','crowdFocus','matchupFocus','balanced','custom'].includes(state.mode)?state.mode:'auto';const w=state.weights??{};for(const key of ['recent','history','matchup','odds','crowd']){const el=$(`weight-${key}`);if(el){const value=Math.round(Number((state.mode==='custom'?state.customWeights?.[key]:w[key])??w[key]??0)*100);el.value=value;$(`weight-${key}-number`).value=value;$(`weight-${key}-value`).textContent=`${value}%`;}}updateWeightTotal();$('league-list').innerHTML=renderLeagueCards(state.leagues);renderMyRank();renderOfficialCompetition();}
const THINKING_ICONS={
 mode:`<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 2.5l2.6 5.4 5.9.8-4.3 4.2 1 5.9L12 16l-5.2 2.8 1-5.9-4.3-4.2 5.9-.8Z" fill="#FF5FA8" stroke="#1D1A4A" stroke-width="2" stroke-linejoin="round"/></svg>`,
 pool:`<svg viewBox="0 0 24 24" width="18" height="18"><circle cx="12" cy="12" r="8.5" fill="#B8B3FF" stroke="#1D1A4A" stroke-width="2"/><path d="M4 12h16M12 3.5c-2.5 4.8-2.5 12.2 0 17" fill="none" stroke="#1D1A4A" stroke-width="1.8"/></svg>`,
 base:`<svg viewBox="0 0 24 24" width="18" height="18"><rect x="3.5" y="11" width="4" height="9" rx="1.5" fill="#B8B3FF" stroke="#1D1A4A" stroke-width="1.8"/><rect x="10" y="6.5" width="4" height="13.5" rx="1.5" fill="#FF5FA8" stroke="#1D1A4A" stroke-width="1.8"/><rect x="16.5" y="3.5" width="4" height="16.5" rx="1.5" fill="#FFE680" stroke="#1D1A4A" stroke-width="1.8"/></svg>`,
 usage:`<svg viewBox="0 0 24 24" width="18" height="18"><path d="M13 2.5L5 13.5h6l-1 8 8.5-11.5h-6Z" fill="#FFE680" stroke="#1D1A4A" stroke-width="2" stroke-linejoin="round"/></svg>`,
 shield:`<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 3l7.5 3.2v5.4c0 4.6-3.1 8.4-7.5 9.6-4.4-1.2-7.5-5-7.5-9.6V6.2Z" fill="#9AE6C2" stroke="#1D1A4A" stroke-width="2" stroke-linejoin="round"/></svg>`,
 rules:`<svg viewBox="0 0 24 24" width="18" height="18"><rect x="3.5" y="4.5" width="17" height="15" rx="3.5" fill="#B8B3FF" stroke="#1D1A4A" stroke-width="2"/><path d="M8 12l2.8 2.8L16.5 9" fill="none" stroke="#1D1A4A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};
function renderThinkingPanel(slate){
 const w=state.weights??{};
 const rPct=Math.round((w.recent??0)*100),hPct=Math.round((w.history??0)*100),mPct=Math.round((w.matchup??0)*100),oPct=Math.round((w.odds??0)*100),cPct=Math.round((w.crowd??0)*100);
 const basePct=Math.max(0,100-rPct-hPct);
 const items=[
  {icon:THINKING_ICONS.mode,tag:`模式 · ${state.selectedMode??state.mode??'auto'}`,badge:`五信号权重`,text:`当前策略：${escapeHtml(state.modeLabel??'自动学习')} — 近期 ${rPct}% · 前五热度 ${cPct}% · 历史对阵 ${hPct}% · 对位 ${mPct}% · 盘口 ${oPct}%`},
  {icon:THINKING_ICONS.base,tag:`本季底座 ${basePct}%`,badge:`先验 0.25 场`,text:`基础分优先取本赛季真实逐场日志（轻量向同位置中位数收缩 0.25 场），融合近 6 场状态（${rPct}%）与近三年对阵（${hPct}%）`},
  {icon:THINKING_ICONS.usage,tag:`伤缺分钟 & 球权`,badge:`防重计保护`,text:`队友缺阵时按五位置重合分配分钟（上限 +18%）；头号核心缺阵优先采用真实无核 On/Off 接管趋势，不与理论跨位球权重复叠加`},
  {icon:THINKING_ICONS.shield,tag:`首发必打 & 风控`,badge:`≤15能防爆雷`,text:`DDL 前 10~15 分钟自动核对首场 NBA 官方首发（确认首发即 100% 必打）；对低分钟/高波动底薪施 -5%~-11% 选阵避坑折扣`},
  {icon:THINKING_ICONS.pool,tag:`当日赛程池`,badge:`${slate.games.length} 场对决`,text:`候选池限定为当日出赛球队（${escapeHtml(slate.games.flatMap(g=>[g.away,g.home]).map(team).join('、'))}）在册球员`},
  {icon:THINKING_ICONS.rules,tag:`背包全局最优`,badge:`150 能量上限`,text:`满足 5 人、150 能量、3前2后/2前3后硬约束${slate.diversification?.enabled?`（今日 ≥8 场启用单场最多 ${slate.diversification.maxPerGame} 人分散风控）`:''}`},
 ];
 return items.map(it=>`<div class="think-row is-rich"><span class="think-icon">${it.icon}</span><div class="think-main"><div class="think-meta"><b>${it.tag}</b><span class="think-pill">${it.badge}</span></div><p>${it.text}</p></div></div>`).join('');
}
// 总榜=全站赛季累计名次（越低越好）；日排名=全站当日名次；日分数=全站当日得分。
// BAO5 无自然月口径，故不提供「月排名」。
// —— 我的排名曲线：三个口径用 select 切换 ——
const RANK_METRICS={
  seasonRank:{label:'总榜排名',suffix:'名',lowerBetter:true,color:'#315efb',fmt:v=>`第 ${v} 名`},
  dayRank:{label:'日排名',suffix:'名',lowerBetter:true,color:'#16a879',fmt:v=>`第 ${v} 名`},
  dayScore:{label:'日分数',suffix:'分',lowerBetter:false,color:'#b36c16',fmt:v=>`${v} 分`},
};
let rankMetric='dayRank';
function renderMyRank(){
  const box=$('my-rank-chart');if(!box)return;
  const meta=RANK_METRICS[rankMetric]??RANK_METRICS.seasonRank;
  const trend=state.myRankTrend??{days:[],latest:null};
  const rows=(trend.days??[]).filter(d=>Number.isFinite(Number(d[rankMetric]))&&Number(d[rankMetric])>0);
  const latest=trend.latest??null;
  const cur=latest&&Number(latest[rankMetric])>0?Number(latest[rankMetric]):null;
  const delta=rankDelta(rows,meta);
  $('rank-summary').innerHTML=`<div><small>当前${meta.label}</small><strong>${cur==null?'—':meta.fmt(cur)}</strong></div><div><small>较首次</small><strong class="rank-arrow ${delta.className}" title="${escapeHtml(delta.label)}" aria-label="${escapeHtml(delta.label)}">${delta.symbol}</strong></div><div><small>统计天数</small><strong>${rows.length} 天</strong></div>`;
  if(!rows.length){box.innerHTML='<div class="empty-state">暂无该口径的历史快照</div>';$('rank-note').textContent='每天结算后自动累积。';return;}
  box.innerHTML=`<svg viewBox="0 0 320 108" preserveAspectRatio="none">${rankLineSvg(rows,meta)}</svg>`;
  $('rank-note').textContent=meta.lowerBetter?'名次数字越小越好；曲线上升代表名次前进。':'分数越高越好；曲线上升代表当日发挥更好。';
}
function renderOfficialCompetition(){
  const box=$('official-result');if(!box)return;
  const competition=state?.officialCompetition;
  if(!competition?.available){box.innerHTML='<span class="official-result-muted">官方资格赛成绩暂不可用</span>';return;}
  if(!competition.name){box.innerHTML='<span class="official-result-muted">暂无官方资格赛成绩</span>';return;}
  const phase=competition.phase==='qualifying'?'资格赛':competition.phase==='playoffs'?'淘汰赛':competition.phase??'官方赛事';
  const rank=competition.rank==null?'—':`${competition.rank}${competition.memberCount?` / ${competition.memberCount}`:''}`;
  box.innerHTML=`<div class="official-result-heading"><div><span class="eyebrow">OFFICIAL QUALIFYING</span><b>${escapeHtml(competition.name)}</b></div><span class="official-result-phase">${escapeHtml(phase)}</span></div><div class="official-result-stats"><div><small>赛事积分</small><strong>${competition.points==null?'—':`${competition.points} 分`}</strong></div><div><small>当前名次</small><strong>${rank}</strong></div></div>`;
}
function rankDelta(rows,meta){
  if(rows.length<2)return {symbol:'—',className:'',label:'暂无可比较的历史排名'};
  const first=Number(rows[0][rankMetric]),current=Number(rows.at(-1)[rankMetric]),change=current-first;
  if(!change)return {symbol:'→',className:'is-flat',label:`与首次相同：${meta.fmt(current)}`};
  const improved=meta.lowerBetter?change<0:change>0;
  const amount=Math.round(Math.abs(change)*10)/10;
  return {symbol:improved?'↑':'↓',className:improved?'is-good':'is-bad',label:`${improved?'较首次改善':'较首次下滑'} ${amount}${meta.suffix==='分'?' 分':` 位`}；首次 ${meta.fmt(first)}，当前 ${meta.fmt(current)}`};
}
function rankLineSvg(rows,meta){
  const vals=rows.map(r=>Number(r[rankMetric]));
  const lo=Math.min(...vals),hi=Math.max(...vals);
  const pad=(hi-lo)*.18||Math.max(1,hi*.05);const top=hi+pad,bottom=Math.max(0,lo-pad);
  const x=i=>rows.length===1?160:12+i*296/(rows.length-1);
  // 名次类指标（lowerBetter）必须反转纵轴：名次数字越小越好，数值越小应画得越高，
  // 这样「名次前进（数字变小）」在图上表现为曲线上升。分数类维持数值越大越高。
  const norm=v=>(v-bottom)/Math.max(1e-6,top-bottom);
  const y=meta.lowerBetter?(v=>22+norm(v)*66):(v=>88-norm(v)*66);
  const ticks=[hi,lo].filter((v,i,a)=>a.indexOf(v)===i);
  return `${ticks.map(v=>`<g><line x1="12" y1="${y(v)}" x2="308" y2="${y(v)}" stroke="#eef0f4" stroke-width="1" stroke-dasharray="3 3"/><text x="308" y="${y(v)-4}" text-anchor="end" font-size="7.5" fill="#a0a5b2">${Math.round(v*10)/10}</text></g>`).join('')}<polyline points="${vals.map((v,i)=>`${x(i)},${y(v)}`).join(' ')}" fill="none" stroke="${meta.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${vals.map((v,i)=>`<circle cx="${x(i)}" cy="${y(v)}" r="2.6" fill="#fff" stroke="${meta.color}" stroke-width="1.8"/><text x="${x(i)}" y="${y(v)-7}" text-anchor="middle" font-size="7.5" fill="${meta.color}">${Math.round(v*10)/10}</text><text x="${x(i)}" y="103" text-anchor="middle" font-size="7.5" fill="#a0a5b2">${rows[i].date.slice(5)}</text>`).join('')}`;
}
function renderTabs(){$('phase-badge').innerHTML=`<i></i> 2026–27 ${state.slates[0]?.phase==='Preseason'?'季前赛测试':'常规赛运行'}`;$('date-tabs').innerHTML=state.slates.map(s=>`<button class="date-tab ${s.dateKey===selectedDate?'active':''}" data-date="${s.dateKey}">${fmtDate(s.dateKey)}<small style="margin-left:5px;opacity:.65">${s.games.length}场</small></button>`).join('');document.querySelectorAll('.date-tab').forEach(b=>b.onclick=()=>{selectedDate=b.dataset.date;render();});}
function playerCard(p,i){const img=p.headshot?`<img class="avatar" src="${escapeHtml(p.headshot)}" loading="lazy" onerror="this.style.visibility='hidden'">`:`<span class="avatar"></span>`;const health=escapeHtml(p.injury?.label??'未列入伤病名单');const name=escapeHtml(p.name??'未知球员');const upside=p.valueBoost>0?`<small class="upside-tag">性价比 +${Math.round(p.valueBoost*100)}%</small>`:'';return `<div class="player-card" data-player="${escapeHtml(p.id)}"><span class="rank">0${i+1}</span><div class="player-ident">${img}<div style="min-width:0"><div class="player-name" data-marquee="${name}">${name}</div><div class="player-sub">${escapeHtml(p.englishName??'')} · ${escapeHtml(team(p.team))} <span class="pos-tag">${p.position==='front'?'前场':'后场'}</span></div></div></div><div class="mini-stat"><small>对手</small><b>${escapeHtml(team(p.opponent))}</b></div><div class="mini-stat"><small>健康状态</small><b class="${p.injury?'status-watch':'status-good'}">${health}</b></div><div class="mini-stat energy-stat"><small>能量</small><b>${escapeHtml(p.energy)}</b></div><div class="mini-stat highlight"><small>预计分</small><b>${escapeHtml(p.projected)}</b>${upside}</div><span class="reason-arrow">›</span></div>`;}

let dashboardFlowFrame=0,lineupMarqueeFrame=0,layoutResizeTimer=0,dashboardCardObserver=null;
function balanceDashboardFlow(){
 const flow=$('dashboard-flow');if(!flow)return;
 const cards=[...flow.children].flatMap(child=>child.matches('article')?[child]:child.classList.contains('dashboard-flow-column')?[...child.children].filter(item=>item.matches('article')):[]).sort((a,b)=>Number(a.dataset.flowOrder)-Number(b.dataset.flowOrder));
 if(!cards.length)return;
 cards.forEach((card,index)=>{if(card.dataset.flowOrder==null)card.dataset.flowOrder=String(index);});
 const columns=Array.from({length:window.matchMedia('(max-width: 780px)').matches?1:2},()=>{const column=document.createElement('div');column.className='dashboard-flow-column';return column;});
 flow.replaceChildren(...columns);
 cards.sort((a,b)=>Number(a.dataset.flowOrder)-Number(b.dataset.flowOrder)).forEach(card=>{
  const shortest=columns.reduce((left,right)=>left.offsetHeight<=right.offsetHeight?left:right);
  shortest.append(card);
 });
 if(window.ResizeObserver){dashboardCardObserver??=new ResizeObserver(()=>scheduleDashboardFlow());flow.querySelectorAll('.dashboard-flow-column>article').forEach(card=>dashboardCardObserver.observe(card));}
}
function scheduleDashboardFlow(){if($('dashboard')?.classList.contains('hidden')||dashboardFlowFrame)return;dashboardFlowFrame=requestAnimationFrame(()=>{dashboardFlowFrame=0;if(!$('dashboard').classList.contains('hidden'))balanceDashboardFlow();});}
function updateLineupNameMarquees(){
 const mobile=window.matchMedia('(max-width: 780px)').matches;
 document.querySelectorAll('#lineup-list .player-name').forEach(name=>{
  name.classList.remove('is-marquee');name.style.removeProperty('--marquee-distance');name.style.removeProperty('--marquee-duration');
  if(!name.dataset.marquee)name.dataset.marquee=name.textContent.trim();
  if(!mobile)return;
  const distance=Math.ceil(name.scrollWidth-name.clientWidth+32);
  if(distance<=40)return;
  name.style.setProperty('--marquee-distance',`${distance}px`);
  name.style.setProperty('--marquee-duration',`${Math.max(6,distance/24)}s`);
  name.classList.add('is-marquee');
 });
}
function scheduleLineupNameMarquees(){if(lineupMarqueeFrame)return;lineupMarqueeFrame=requestAnimationFrame(()=>{lineupMarqueeFrame=0;updateLineupNameMarquees();});}
window.addEventListener('resize',()=>{clearTimeout(layoutResizeTimer);layoutResizeTimer=setTimeout(()=>{scheduleDashboardFlow();scheduleLineupNameMarquees();},90);});
if(document.fonts?.ready)document.fonts.ready.then(scheduleLineupNameMarquees);

function renderConstraintOptions(slate){
 const allPlayers=state.slates.flatMap(s=>s.players??[]), find=id=>allPlayers.find(p=>String(p.id)===String(id));
 for(const [key,id] of [['mustHave','must-have'],['notInclude','not-include']]){$(`${id}-chips`).innerHTML=playerConstraints[key].map((pid,i)=>{const p=find(pid);return p?constraintPlayerRow(p,key,true,i):`<span class="player-chip">${pid}</span>`;}).join('');$(`${id}-chips`).querySelectorAll('[data-remove]').forEach(button=>button.onclick=event=>{event.stopPropagation();playerConstraints[key]=playerConstraints[key].filter(x=>x!==button.dataset.remove);constraintsApplied=false;renderConstraintOptions(slate);markModelPending(true);});}
 $('constraint-count').textContent=`包含 ${playerConstraints.mustHave.length}/4 · 排除 ${playerConstraints.notInclude.length} 人`;
 if(constraintsApplied&&(playerConstraints.mustHave.length||playerConstraints.notInclude.length||Number($('lineup-budget').value)<150))queueMicrotask(()=>applyPlayerConstraints(slate));
}
function constraintPlayerRow(p,key,selected=false,index=0){if(selected){const kind=key==='notInclude'?'is-excluded':'is-included';const row=playerCard(p,index).replace('class="player-card"',`class="player-card constraint-player-row ${kind}"`).replace('<span class="reason-arrow">›</span></div>',`<button type="button" data-remove="${p.id}" data-kind="${key}" aria-label="移除 ${p.name??p.englishName??p.id}">×</button></div>`);return row;}const img=p.headshot?`<img src="${p.headshot}" alt="" onerror="this.style.visibility='hidden'">`:'<span class="constraint-avatar"></span>';return `<span class="suggestion-player-row">${img}<span class="constraint-player-info"><b>${p.name??p.englishName??p.id}</b><small>${p.englishName??''} · ${team(p.team)} <i class="pos-tag">${p.position==='front'?'前场':'后场'}</i></small></span></span>`;}
function applyPlayerConstraints(slate){
 const included=playerConstraints.mustHave, excluded=playerConstraints.notInclude, players=slate.players??[], budget=Number($('lineup-budget').value);
 if(!Number.isInteger(budget)||budget<1||budget>150){$('constraint-message').textContent='预算上限必须是 1 到 150 之间的整数';return false;}
 const forced=players.filter(p=>included.includes(String(p.id)));
 if(forced.length!==included.length){$('constraint-message').textContent='必须包含的球员不在当天候选池，请切换日期或移除';return false;}
 if(forced.some(p=>excluded.includes(String(p.id)))){$('constraint-message').textContent='同一球员不能同时包含和排除';return false;}
 if(forced.length>5){$('constraint-message').textContent='必须包含球员不能超过阵容人数 5 人';return false;}
 if(forced.reduce((n,p)=>n+Number(p.energy||0),0)>budget){$('constraint-message').textContent=`必须包含球员的总能量已超过预算上限 ${budget}`;return false;}
 let best=null;const pool=players.filter(p=>!excluded.includes(String(p.id))&&!included.includes(String(p.id))),base=forced,baseEnergy=forced.reduce((n,p)=>n+Number(p.energy||0),0),baseFront=forced.filter(p=>p.position==='front').length,baseScore=forced.reduce((n,p)=>n+Number(p.selectionScore??p.projected??0),0),perGameCap=slate.diversification?.enabled?Number(slate.diversification.maxPerGame):0,forcedGameCounts=new Map();
 if(perGameCap)for(const player of base)if(player.gameId)forcedGameCounts.set(String(player.gameId),(forcedGameCounts.get(String(player.gameId))??0)+1);
 const gameCountsKey=picks=>{if(!perGameCap)return '';const counts=new Map();for(const pick of picks)if(pick.gameId)counts.set(String(pick.gameId),(counts.get(String(pick.gameId))??0)+1);return JSON.stringify([...counts].sort((a,b)=>a[0].localeCompare(b[0])));};
 const dpKey=(count,front,energy,picks)=>`${count}|${front}|${energy}|${gameCountsKey(picks)}`;
 let dp=new Map([[dpKey(base.length,baseFront,baseEnergy,base),{count:base.length,front:baseFront,energy:baseEnergy,score:baseScore,picks:base}]]);
 for(const player of pool){const next=new Map(dp);for(const value of dp.values()){if(value.count>=5)continue;if(perGameCap&&player.gameId){const gameKey=String(player.gameId),sameGame=value.picks.filter(p=>String(p.gameId??'')===gameKey).length,limit=Math.max(perGameCap,forcedGameCounts.get(gameKey)??0);if(sameGame>=limit)continue;}const energy=value.energy+Number(player.energy||0);if(energy>budget)continue;const front=value.front+(player.position==='front'?1:0);if(front>3)continue;const count=value.count+1,picks=[...value.picks,player],key=dpKey(count,front,energy,picks),score=value.score+Number(player.selectionScore??player.projected??0),old=next.get(key);if(!old||score>old.score)next.set(key,{count,front,energy,score,picks});}dp=next;}
 for(const value of dp.values())if(value.count===5&&[2,3].includes(value.front)&&(!best||value.score>best.selectionExpected))best={...value,players:value.picks,expected:Number(value.picks.reduce((sum,p)=>sum+Number(p.projected||0),0).toFixed(1)),selectionExpected:Number(value.score.toFixed(1)),formation:`${value.front}前${5-value.front}后`};
 if(!best){slate.recommendationUnavailable=true;renderLineupSyncStatus(slate);renderLineupView(slate);$('constraint-message').textContent=`这些约束下没有可行阵容：检查 ${budget} 能量预算和前后场人数`;return false;}
 slate.lineup={...slate.lineup,...best,energyCap:budget};slate.recommendationUnavailable=false;renderLineupView(slate);renderLineupSyncStatus(slate);$('constraint-message').textContent=`已按约束选出阵容 · ${best.formation} · ${best.energy}/${budget} 能量`;
 return true;
}function renderDataNotices(slate){
 const notices=[];
 const missingOdds=(slate.games??[]).filter(game=>game.oddsTotal==null&&game.spreadText==null);
 if(missingOdds.length){
  const nowMs=Date.now();
  const allFarFuture=missingOdds.every(game=>{const tipMs=Date.parse(game.utc??'');return Number.isFinite(tipMs)&&tipMs-nowMs>36*3600_000;});
  const matchups=missingOdds.map(game=>`${team(game.away)} @ ${team(game.home)}`).join('、');
  notices.push(allFarFuture
   ?`<div class="data-notice"><b>远期赛程暂未开盘</b><span>以下远期比赛庄家尚未开出盘口：${matchups}；开盘后将自动实时同步，当前预计分暂按中性盘口估算。</span></div>`
   :`<div class="data-notice"><b>赔率数据暂时找不到</b><span>以下比赛没有可用的盘口数据：${matchups}。预计分未应用赔率修正。</span></div>`);
 }
 const missingHistory=(slate.lineup?.players??[]).filter(player=>player.historyMatchupAvailable===false);
 if(missingHistory.length){
  const names=missingHistory.map(player=>player.name??player.englishName??String(player.id)).join('、');
  notices.push(`<div class="data-notice"><b>部分球员缺少历史对阵样本</b><span>未找到以下球员的对阵记录：${escapeHtml(names)}。其对阵修正按中性值处理。</span></div>`);
 }
 const stats=state.sources?.playerStats;
 if(stats?.staleFailures>0){
  const failed=(stats.failures??[]).map(item=>`${item.player}（${item.error}）`).join('、');
  notices.push(`<div class="data-notice"><b>后台球员日志抓取失败 ${stats.staleFailures} 人</b><span>${escapeHtml(failed||'无法读取部分球员的历史赛季日志，使用本地缓存或现有赛季数据。')}</span></div>`);
 }
 if(slate.diagnostics?.noBaselineCount>0){
  const names=slate.diagnostics.noBaselinePlayers??[];
  const injuryNames=(slate.diagnostics.noBaselineDetails??[]).filter(item=>item.injury).map(item=>`${item.name}（${item.injury}）`);
  const detail=injuryNames.length?`其中 ${injuryNames.join('、')} 已有缺阵记录，不会进入推荐阵容；其他球员因没有可用赛季或季前赛样本，当前暂按 0 分处理。`:'系统暂时无法从本赛季、上赛季常规赛或季前赛日志取得其得分样本，当前按 0 分处理。';
  notices.push(`<div class="data-notice"><b>${slate.diagnostics.noBaselineCount} 名候选球员缺少得分基准</b><span>包括 ${escapeHtml(names.join('、'))}。${escapeHtml(detail)}</span></div>`);
 }
 if(slate.diagnostics?.zeroProjectionCount===slate.players?.length&&slate.players?.length){
  notices.push('<div class="data-notice"><b>预计分数据异常</b><span>当天所有候选球员的预计分均为 0。请检查数据源或球员日志接口；后台错误会在此处显示。</span></div>');
 }
 for(const warning of state.diagnostics?.warnings??[]){
  if(warning.includes('伤病报告刷新失败')) notices.push(`<div class="data-notice"><b>后台数据刷新提示</b><span>${escapeHtml(warning)}</span></div>`);
 }
 const backendErrors=state.diagnostics?.backendErrors??[];
 if(backendErrors.length){
  const details=backendErrors.slice(0,5).join('；');
  notices.push(`<div class="data-notice"><b>后台有 ${backendErrors.length} 条联赛数据错误</b><span>${escapeHtml(details)}${backendErrors.length>5?`；另有 ${backendErrors.length-5} 条` : ''}</span></div>`);
 }
  $('data-notices').innerHTML=notices.join('');
 $('data-notices').classList.toggle('hidden',notices.length===0);
  renderDataFreshness();
}
function renderDataFreshness(){
 const history=state?.sources?.historyMatchup??{},defense=state?.sources?.defense??{},oddsSrc=state?.sources?.odds??{};
 const rows=[];
 if(oddsSrc.fetchedAt)rows.push(`<div class="fresh-row"><span><i>🎲</i>盘口赔率</span><b>${formatTimestamp(oddsSrc.fetchedAt)}</b></div>`);
 rows.push(`<div class="fresh-row"><span><i>📚</i>历史对阵库</span><b>${formatTimestamp(history.updatedAt)}</b></div>`);
 if(history.currentSeasonUpdatedAt)rows.push(`<div class="fresh-row"><span><i>🏀</i>本季日志 <small>${escapeHtml(history.currentSeasonGames??'—')} 场</small></span><b>${formatTimestamp(history.currentSeasonUpdatedAt)}</b></div>`);
 rows.push(`<div class="fresh-row"><span><i>🛡️</i>位置对位库</span><b>${formatTimestamp(defense.updatedAt)}</b></div>`);
 $('source-freshness').innerHTML=rows.join('');
 // 顶部「数据同步」栏同步展示最近一次更新时间
 const matchupEl=$('live-freshness-matchup'),defenseEl=$('live-freshness-defense');
 if(matchupEl)matchupEl.textContent=formatTimestamp(history.updatedAt);
 if(defenseEl)defenseEl.textContent=formatTimestamp(defense.updatedAt);
}
function roundedRectPath(ctx,x,y,width,height,radius){
 const r=Math.max(0,Math.min(radius,width/2,height/2));
 ctx.beginPath();
 ctx.moveTo(x+r,y);
 ctx.arcTo(x+width,y,x+width,y+height,r);
 ctx.arcTo(x+width,y+height,x,y+height,r);
 ctx.arcTo(x,y+height,x,y,r);
 ctx.arcTo(x,y,x+width,y,r);
 ctx.closePath();
}
function roundedRect(ctx,x,y,width,height,radius,fill,stroke=null,lineWidth=1){
 roundedRectPath(ctx,x,y,width,height,radius);
 if(fill){ctx.fillStyle=fill;ctx.fill();}
 if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=lineWidth;ctx.stroke();}
}
function fitCanvasText(ctx,value,maxWidth){const text=String(value??'—');if(ctx.measureText(text).width<=maxWidth)return text;let clipped=text;while(clipped.length>1&&ctx.measureText(clipped+'…').width>maxWidth)clipped=clipped.slice(0,-1);return clipped+'…';}
function shareDateParts(dateKey){
 const match=String(dateKey??'').match(/^(\d{4})-(\d{2})-(\d{2})$/);
 if(!match)return {year:'',month:'--',day:'--',mmdd:fmtDate(dateKey),full:String(dateKey??'—'),weekday:'比赛日'};
 const [,year,month,day]=match;
 const d=new Date(`${year}-${month}-${day}T12:00:00Z`);
 const weekdays=['周日','周一','周二','周三','周四','周五','周六'];
 return {
  year,
  month,
  day,
  mmdd:`${month} / ${day}`,
  full:`${year}年${Number(month)}月${Number(day)}日`,
  weekday:weekdays[d.getUTCDay()]??'比赛日',
 };
}
function playerHeadshot(player){
 const existing=player?.headshot??player?.photoUrl??player?.imageUrl??'',photoId=String(existing).match(/\/(\d+)\.(?:png|jpe?g|webp)(?:[?#].*)?$/i)?.[1];
 const ids=[player?.code,player?.nbaId,player?.nba_id,photoId,player?.id].map(value=>String(value??'')).filter(value=>/^\d+$/.test(value));
 if(ids.length)return `/api/player-headshot?ids=${[...new Set(ids)].slice(0,4).join(',')}`;
 return existing||null;
}function loadShareAvatar(source){return new Promise(resolve=>{if(!source)return resolve(null);const image=new Image(),timeout=setTimeout(()=>resolve(null),20000);image.crossOrigin='anonymous';image.onload=()=>{clearTimeout(timeout);resolve(image);};image.onerror=()=>{clearTimeout(timeout);resolve(null);};image.src=source;});}
async function buildShareCanvas({kind,badgeLabel,tagline,dateKey,gameCount=0,rows,summary,metrics=[]}){
 const FONT_SANS='"DM Sans", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';
 const isLineup=kind==='lineup',isValue=kind==='value',showEnergy=isLineup||kind==='top20'||isValue,showValue=isValue;
 const dpr=2,width=1080;
 const cardX=36,cardY=36,cardW=1008;
 const headerH=258;
 const metricsY=cardY+headerH+22,metricsH=metrics.length?104:0;
 const tableHeadY=cardY+headerH+(metrics.length?metricsH+42:24),tableHeadH=42;
 const rowStart=tableHeadY+tableHeadH+12;
 const rowHeight=isLineup?92:80;
 const footerY=rowStart+rows.length*rowHeight+20,footerH=166;
 const cardH=(footerY+footerH+32)-cardY;
 const height=cardY+cardH+36;

 const canvas=document.createElement('canvas');
 canvas.width=width*dpr;
 canvas.height=height*dpr;
 const ctx=canvas.getContext('2d');
 ctx.scale(dpr,dpr);

 const [shareRows,mascot,brandLogo]=await Promise.all([
  Promise.all(rows.map(async player=>({...player,avatarImage:await loadShareAvatar(player.avatar)}))),
  loadShareAvatar('/mascot-logo.png'),
  loadShareAvatar('/brand-logo.png'),
 ]);

 // 1. 网页同款暖米色纸感底纹 + 建筑细网格 + 右上角柔光
 ctx.fillStyle='#F3EEE3';
 ctx.fillRect(0,0,width,height);
 const glow=ctx.createRadialGradient(width*0.86,40,20,width*0.86,40,460);
 glow.addColorStop(0,'rgba(217,84,30,0.11)');
 glow.addColorStop(1,'rgba(217,84,30,0)');
 ctx.fillStyle=glow;
 ctx.fillRect(0,0,width,520);
 ctx.strokeStyle='rgba(17,17,17,0.028)';
 ctx.lineWidth=1;
 for(let gx=0;gx<width;gx+=56){ctx.beginPath();ctx.moveTo(gx,0);ctx.lineTo(gx,height);ctx.stroke();}
 for(let gy=0;gy<height;gy+=56){ctx.beginPath();ctx.moveTo(0,gy);ctx.lineTo(width,gy);ctx.stroke();}

 // 2. 主画布卡片（象牙白 #FAF7F0 + 暖砂描边 #DFD7C6）
 ctx.save();
 ctx.shadowColor='rgba(17,17,17,0.065)';
 ctx.shadowBlur=30;
 ctx.shadowOffsetY=10;
 roundedRect(ctx,cardX,cardY,cardW,cardH,26,'#FAF7F0');
 ctx.restore();
 roundedRect(ctx,cardX,cardY,cardW,cardH,26,null,'#DFD7C6',1.5);

 // 3. 头部题头区（编辑部暖砂渐变 + 顶部焦橙光轨）
 ctx.save();
 roundedRectPath(ctx,cardX,cardY,cardW,cardH,26);
 ctx.clip();
 const headGrad=ctx.createLinearGradient(cardX,cardY,cardX+cardW,cardY+headerH);
 headGrad.addColorStop(0,'#EFE9DB');
 headGrad.addColorStop(0.68,'#FAF7F0');
 headGrad.addColorStop(1,'#F7EFE6');
 ctx.fillStyle=headGrad;
 ctx.fillRect(cardX,cardY,cardW,headerH);
 const topBarGrad=ctx.createLinearGradient(cardX,0,cardX+cardW,0);
 topBarGrad.addColorStop(0,'#111111');
 topBarGrad.addColorStop(0.42,'#D9541E');
 topBarGrad.addColorStop(0.72,'#F27944');
 topBarGrad.addColorStop(1,'#111111');
 ctx.fillStyle=topBarGrad;
 ctx.fillRect(cardX,cardY,cardW,5);
 ctx.restore();

 // 头部分割线（焦橙引导段 + 细线）
 ctx.fillStyle='#DFD7C6';
 ctx.fillRect(cardX+36,cardY+headerH,cardW-72,1);
 ctx.fillStyle='#D9541E';
 ctx.fillRect(cardX+36,cardY+headerH-1,132,2.5);

 // 左侧题头排版
 const leftX=76;
 roundedRect(ctx,leftX,74,22,3,1.5,'#D9541E');
 ctx.fillStyle='#867F74';
 ctx.font=`700 14px ${FONT_SANS}`;
 ctx.fillText('ZICONGJIANG  ·  NBA SIGNAL ENGINE  ·  BAO5 严选模型',leftX+32,80);

 // 主标题：「紫葱酱 · 每日 NBA BAO5 球员严选」（BAO5 用品牌焦橙高亮）
 ctx.font=`800 40px ${FONT_SANS}`;
 const titlePrefix='紫葱酱 · 每日 NBA ';
 const titleAccent='BAO5';
 const titleSuffix=' 球员严选';
 ctx.fillStyle='#111111';
 ctx.fillText(titlePrefix,leftX,138);
 const prefixW=ctx.measureText(titlePrefix).width;
 ctx.fillStyle='#D9541E';
 ctx.fillText(titleAccent,leftX+prefixW,138);
 const accentW=ctx.measureText(titleAccent).width;
 ctx.fillStyle='#111111';
 ctx.fillText(titleSuffix,leftX+prefixW+accentW,138);

 // 副标题胶囊（如「每日高分榜 · TOP 20」/「高性价比榜 · TOP 10」）+ 「冲刺每日前 50」导语
 ctx.font=`700 18px ${FONT_SANS}`;
 const pillPadX=18,pillH=38,pillY=162;
 const pillW=Math.ceil(ctx.measureText(badgeLabel).width)+pillPadX*2;
 roundedRect(ctx,leftX,pillY,pillW,pillH,19,'#D9541E');
 ctx.fillStyle='#FAF7F0';
 ctx.textAlign='center';
 ctx.fillText(badgeLabel,leftX+pillW/2,pillY+25.5);
 ctx.textAlign='left';

 ctx.fillStyle='#111111';
 ctx.font=`700 20px ${FONT_SANS}`;
 ctx.fillText(fitCanvasText(ctx,tagline,688-pillW-16),leftX+pillW+16,pillY+26);

 // 说明摘要行
 ctx.fillStyle='#5E5950';
 ctx.font=`500 16.5px ${FONT_SANS}`;
 ctx.fillText(fitCanvasText(ctx,summary,688),leftX,240);

 // 右侧高醒目日历牌（焦黑底 #111111 + 焦橙眉条 #D9541E + 超大号日期）
 const dateInfo=shareDateParts(dateKey);
 const dateX=786,dateY=68,dateW=218,dateH=194;
 ctx.save();
 ctx.shadowColor='rgba(17,17,17,0.14)';
 ctx.shadowBlur=18;
 ctx.shadowOffsetY=6;
 roundedRect(ctx,dateX,dateY,dateW,dateH,20,'#111111');
 ctx.restore();
 ctx.save();
 roundedRectPath(ctx,dateX,dateY,dateW,dateH,20);
 ctx.clip();
 ctx.fillStyle='#D9541E';
 ctx.fillRect(dateX,dateY,dateW,44);
 ctx.restore();
 roundedRect(ctx,dateX,dateY,dateW,dateH,20,null,'rgba(217,84,30,0.45)',1.5);

 ctx.textAlign='center';
 ctx.fillStyle='#FAF7F0';
 ctx.font=`700 15.5px ${FONT_SANS}`;
 ctx.fillText(`NBA 比赛日 · ${dateInfo.weekday}`,dateX+dateW/2,dateY+28);

 ctx.fillStyle='#FAF7F0';
 ctx.font=`800 50px ${FONT_SANS}`;
 ctx.fillText(dateInfo.mmdd,dateX+dateW/2,dateY+112);

 ctx.fillStyle='#F29B76';
 ctx.font=`600 15.5px ${FONT_SANS}`;
 ctx.fillText(dateInfo.full,dateX+dateW/2,dateY+146);

 roundedRect(ctx,dateX+34,dateY+158,dateW-68,24,12,'rgba(243,238,227,0.10)');
 ctx.fillStyle='#D8D0C2';
 ctx.font=`600 13px ${FONT_SANS}`;
 ctx.fillText(gameCount>0?`当日共 ${gameCount} 场对决`:'美东赛程日严选',dateX+dateW/2,dateY+175);
 ctx.textAlign='left';

 // 4. 阵容核心指标栏（仅阵容图展示）
 if(metrics.length){
  const gap=14,boxWidth=(936-gap*2)/3;
  metrics.forEach((metric,index)=>{
   const x=72+index*(boxWidth+gap);
   roundedRect(ctx,x,metricsY,boxWidth,metricsH,15,'#EFE9DB','#DFD7C6',1);
   ctx.fillStyle='#5E5950';
   ctx.font=`600 15.5px ${FONT_SANS}`;
   ctx.fillText(metric.label,x+20,metricsY+34);
   ctx.fillStyle=index===0?'#D9541E':'#111111';
   ctx.font=`800 28px ${FONT_SANS}`;
   ctx.fillText(fitCanvasText(ctx,metric.value,boxWidth-40),x+20,metricsY+75);
  });
 }

 // 5. 表头栏
 const projectedX=isValue?724:842,energyX=isValue?838:976,valueCenterX=944;
 roundedRect(ctx,72,tableHeadY,936,tableHeadH,11,'#EFE9DB','#DFD7C6',1);
 ctx.fillStyle='#5E5950';
 ctx.font=`700 15px ${FONT_SANS}`;
 ctx.fillText('排名',90,tableHeadY+26.5);
 ctx.fillText('球员 / 球队 · 位置 · 对手',210,tableHeadY+26.5);
 ctx.textAlign='right';
 ctx.fillText('模型预计分',projectedX,tableHeadY+26.5);
 if(showEnergy)ctx.fillText('能量',energyX,tableHeadY+26.5);
 if(showValue){
  ctx.textAlign='center';
  ctx.fillText('分 / 能量',valueCenterX,tableHeadY+26.5);
 }
 ctx.textAlign='left';

 // 6. 球员数据行
 shareRows.forEach((player,index)=>{
  const y=rowStart+index*rowHeight,rowCardH=rowHeight-8;
  const isTop3=index<3;
  const rowFill=isTop3?'#FBF1EA':(index%2===0?'#FFFFFF':'#F5F0E4');
  const rowBorder=isTop3?'rgba(217,84,30,0.30)':'#E5DEC9';
  roundedRect(ctx,72,y,936,rowCardH,14,rowFill,rowBorder,1);

  if(isTop3){
   ctx.save();
   roundedRectPath(ctx,72,y,936,rowCardH,14);
   ctx.clip();
   ctx.fillStyle=index===0?'#D9541E':'#111111';
   ctx.fillRect(72,y,5,rowCardH);
   ctx.restore();
  }

  // 排名徽章
  const rankStr=String(index+1).padStart(2,'0');
  const rankCenterX=107,rankCenterY=y+rowCardH/2;
  if(isTop3){
   roundedRect(ctx,rankCenterX-19,rankCenterY-18,38,36,10,index===0?'#D9541E':'#111111');
   ctx.fillStyle='#FAF7F0';
   ctx.font=`800 18px ${FONT_SANS}`;
   ctx.textAlign='center';
   ctx.fillText(rankStr,rankCenterX,rankCenterY+6.5);
   ctx.textAlign='left';
  }else{
   ctx.fillStyle='#867F74';
   ctx.font=`700 19px ${FONT_SANS}`;
   ctx.textAlign='center';
   ctx.fillText(rankStr,rankCenterX,rankCenterY+7);
   ctx.textAlign='left';
  }

  // 球员圆形头像
  const avatarSize=52,avatarX=142,avatarY=y+(rowCardH-avatarSize)/2;
  ctx.save();
  ctx.beginPath();
  ctx.arc(avatarX+avatarSize/2,avatarY+avatarSize/2,avatarSize/2,0,Math.PI*2);
  ctx.clip();
  ctx.fillStyle='#EFE9DB';
  ctx.fillRect(avatarX,avatarY,avatarSize,avatarSize);
  if(player.avatarImage){
   const image=player.avatarImage,scale=Math.max(avatarSize/image.width,avatarSize/image.height);
   const drawW=image.width*scale,drawH=image.height*scale;
   ctx.drawImage(image,avatarX+(avatarSize-drawW)/2,avatarY+(avatarSize-drawH)/2,drawW,drawH);
  }
  ctx.restore();
  ctx.beginPath();
  ctx.arc(avatarX+avatarSize/2,avatarY+avatarSize/2,avatarSize/2,0,Math.PI*2);
  ctx.strokeStyle='#DFD7C6';
  ctx.lineWidth=1.5;
  ctx.stroke();
  if(!player.avatarImage){
   ctx.fillStyle='#5E5950';
   ctx.font=`700 21px ${FONT_SANS}`;
   ctx.textAlign='center';
   ctx.fillText(String(player.name??'球').slice(0,1),avatarX+avatarSize/2,avatarY+34);
   ctx.textAlign='left';
  }

  // 姓名与对阵副标题
  const textX=210,maxTextW=isValue?405:505;
  ctx.fillStyle='#111111';
  ctx.font=`700 21px ${FONT_SANS}`;
  ctx.fillText(fitCanvasText(ctx,player.name,maxTextW),textX,y+rowCardH/2-5);

  const metaParts=[player.team,player.position,player.opponent?`vs ${player.opponent}`:null].filter(Boolean);
  ctx.fillStyle='#6E685E';
  ctx.font=`500 15px ${FONT_SANS}`;
  ctx.fillText(fitCanvasText(ctx,metaParts.join('  ·  ')||'—',maxTextW),textX,y+rowCardH/2+20);

  // 预计分 / 能量 / 性价比胶囊
  ctx.textAlign='right';
  ctx.fillStyle='#D9541E';
  ctx.font=`800 24px ${FONT_SANS}`;
  ctx.fillText(player.projected==null||!Number.isFinite(Number(player.projected))?'—':Number(player.projected).toFixed(1),projectedX,y+rowCardH/2+8);

  if(showEnergy){
   ctx.fillStyle='#111111';
   ctx.font=`700 20px ${FONT_SANS}`;
   ctx.fillText(player.energy==null?'—':String(player.energy),energyX,y+rowCardH/2+8);
  }
  if(showValue){
   const ratioText=Number.isFinite(Number(player.valueRatio))?Number(player.valueRatio).toFixed(2):'—';
   roundedRect(ctx,valueCenterX-43,y+(rowCardH-34)/2,86,34,10,'rgba(24,134,75,0.11)','rgba(24,134,75,0.28)',1);
   ctx.fillStyle='#18864B';
   ctx.font=`800 19.5px ${FONT_SANS}`;
   ctx.textAlign='center';
   ctx.fillText(ratioText,valueCenterX,y+rowCardH/2+7);
  }
  ctx.textAlign='left';
 });

 // 7. 底部创作者签名卡（Slogan + 紫葱酱品牌字标 + 各平台关注胶囊 + 像素小人形象）
 roundedRect(ctx,72,footerY,936,footerH,20,'#FFFFFF','#DFD7C6',1.5);
 roundedRect(ctx,72,footerY+26,5,footerH-52,2.5,'#D9541E');

 let sloganX=100;
 if(brandLogo){
  ctx.save();
  ctx.globalCompositeOperation='multiply';
  const logoH=68,logoW=Math.round(logoH*(brandLogo.width/Math.max(1,brandLogo.height)));
  ctx.drawImage(brandLogo,94,footerY+18,logoW,logoH);
  ctx.restore();
  ctx.fillStyle='#DFD7C6';
  ctx.fillRect(94+logoW+14,footerY+26,1.5,52);
  sloganX=94+logoW+32;
 }

 ctx.fillStyle='#111111';
 ctx.font=`800 28px ${FONT_SANS}`;
 ctx.fillText('跟着紫葱酱，每日选好将',sloganX,footerY+62);

 // 平台徽章行
 ctx.fillStyle='#EFE9DB';
 ctx.fillRect(96,footerY+97,732,1);
 const badges=[
  {label:'小红书',fill:'#FDECEC',border:'rgba(200,62,75,0.26)',text:'#C83E4B'},
  {label:'公众号',fill:'#E8F5EE',border:'rgba(24,134,75,0.26)',text:'#18864B'},
  {label:'B站',fill:'#FFF0E8',border:'rgba(217,84,30,0.30)',text:'#D9541E'},
 ];
 let badgeX=96;
 const badgeY=footerY+112,badgeH=34;
 ctx.font=`700 15px ${FONT_SANS}`;
 badges.forEach(badge=>{
  const bw=Math.ceil(ctx.measureText(badge.label).width)+30;
  roundedRect(ctx,badgeX,badgeY,bw,badgeH,10,badge.fill,badge.border,1);
  ctx.fillStyle=badge.text;
  ctx.textAlign='center';
  ctx.fillText(badge.label,badgeX+bw/2,badgeY+22.5);
  ctx.textAlign='left';
  badgeX+=bw+10;
 });
 ctx.fillStyle='#5E5950';
 ctx.font=`600 16px ${FONT_SANS}`;
 ctx.fillText('全平台同名「紫葱酱」· 欢迎关注',badgeX+6,badgeY+23);

 if(mascot){
  ctx.save();
  ctx.globalCompositeOperation='multiply';
  ctx.drawImage(mascot,848,footerY+10,144,144);
  ctx.restore();
 }
 return canvas;
}
async function buildHot5ShareCanvas({dateKey,gameCount=0,frontRows=[],backRows=[],cutoffs=null}){
 const FONT_SANS='"DM Sans", "Nunito", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';
 const dpr=2,width=1080;
 const cardX=36,cardY=36,cardW=1008;
 const headerH=222;
 const hasCutoffs=Boolean(cutoffs?.top50?.point!=null&&cutoffs?.top100?.point!=null);
 const cutoffY=cardY+headerH+22,cutoffH=hasCutoffs?88:0;

 const secTitleH=44,tableHeadH=40,rowHeight=84,secGap=28;
 const frontSecY=cardY+headerH+(hasCutoffs?cutoffH+38:24);
 const frontHeadY=frontSecY+secTitleH+10;
 const frontRowStart=frontHeadY+tableHeadH+10;
 const backSecY=frontRowStart+frontRows.length*rowHeight+secGap;
 const backHeadY=backSecY+secTitleH+10;
 const backRowStart=backHeadY+tableHeadH+10;

 const footerY=backRowStart+backRows.length*rowHeight+26,footerH=166;
 const cardH=(footerY+footerH+30)-cardY;
 const height=cardY+cardH+40;

 const canvas=document.createElement('canvas');
 canvas.width=width*dpr;
 canvas.height=height*dpr;
 const ctx=canvas.getContext('2d');
 ctx.scale(dpr,dpr);

 const [shareFront,shareBack,mascot,brandLogo]=await Promise.all([
  Promise.all(frontRows.map(async player=>({...player,avatarImage:await loadShareAvatar(player.avatar)}))),
  Promise.all(backRows.map(async player=>({...player,avatarImage:await loadShareAvatar(player.avatar)}))),
  loadShareAvatar('/mascot-logo.png'),
  loadShareAvatar('/brand-logo.png'),
 ]);

 // 1. Sakuga 暖奶油纸底 + 淡紫圆点底纹 + 右上粉紫柔光
 ctx.fillStyle='#FFFDF7';
 ctx.fillRect(0,0,width,height);
 const glowPink=ctx.createRadialGradient(width*0.86,60,20,width*0.86,60,460);
 glowPink.addColorStop(0,'rgba(255,95,168,0.16)');
 glowPink.addColorStop(0.55,'rgba(184,179,255,0.14)');
 glowPink.addColorStop(1,'rgba(184,179,255,0)');
 ctx.fillStyle=glowPink;
 ctx.fillRect(0,0,width,540);
 ctx.fillStyle='rgba(184,179,255,0.34)';
 for(let gx=24;gx<width;gx+=32){
  for(let gy=24;gy<height;gy+=32){
   ctx.beginPath();
   ctx.arc(gx,gy,1.6,0,Math.PI*2);
   ctx.fill();
  }
 }

 // 2. 主画布卡片（竖屏贴纸硬偏移阴影 + #1D1A4A 墨蓝描边）
 roundedRect(ctx,cardX+10,cardY+10,cardW,cardH,28,'#B8B3FF');
 roundedRect(ctx,cardX,cardY,cardW,cardH,28,'#FFFFFF','#1D1A4A',2.8);

 // 3. 顶部 Sakuga 彩条 + 柔紫渐变头区
 ctx.save();
 roundedRectPath(ctx,cardX,cardY,cardW,cardH,28);
 ctx.clip();
 const headGrad=ctx.createLinearGradient(cardX,cardY,cardX+cardW,cardY+headerH);
 headGrad.addColorStop(0,'#F5F3FF');
 headGrad.addColorStop(0.65,'#FFFDF7');
 headGrad.addColorStop(1,'#FFF0F7');
 ctx.fillStyle=headGrad;
 ctx.fillRect(cardX,cardY,cardW,headerH);
 const topBar=ctx.createLinearGradient(cardX,0,cardX+cardW,0);
 topBar.addColorStop(0,'#1D1A4A');
 topBar.addColorStop(0.45,'#B8B3FF');
 topBar.addColorStop(0.75,'#FF5FA8');
 topBar.addColorStop(1,'#1D1A4A');
 ctx.fillStyle=topBar;
 ctx.fillRect(cardX,cardY,cardW,8);
 ctx.restore();

 // 头部分割虚线
 ctx.save();
 ctx.strokeStyle='#B8B3FF';
 ctx.lineWidth=2;
 ctx.setLineDash([8,6]);
 ctx.beginPath();
 ctx.moveTo(cardX+36,cardY+headerH);
 ctx.lineTo(cardX+cardW-36,cardY+headerH);
 ctx.stroke();
 ctx.restore();

 // 左侧极简主标题（不放“前场/后场”位置名，留给下方各自小标题）
 const leftX=76;
 roundedRect(ctx,leftX,74,24,4,2,'#FF5FA8');
 ctx.fillStyle='#6E6A8A';
 ctx.font=`800 14px ${FONT_SANS}`;
 ctx.fillText('ZICONGJIANG  ·  BAO5',leftX+34,81);

 ctx.font=`900 42px ${FONT_SANS}`;
 const p1='紫葱酱 · 每日 NBA ',p2='BAO5',p3=' 预测';
 ctx.fillStyle='#1D1A4A';
 ctx.fillText(p1,leftX,140);
 const w1=ctx.measureText(p1).width;
 ctx.fillStyle='#FF5FA8';
 ctx.fillText(p2,leftX+w1,140);
 const w2=ctx.measureText(p2).width;
 ctx.fillStyle='#1D1A4A';
 ctx.fillText(p3,leftX+w1+w2,140);

 // 通用副标胶囊：每日 HOT 5 预测
 const mainPill='每日 HOT 5 预测';
 ctx.font=`900 21px ${FONT_SANS}`;
 const pillW=Math.ceil(ctx.measureText(mainPill).width)+44,pillH=44,pillY=164;
 roundedRect(ctx,leftX+4,pillY+4,pillW,pillH,14,'#1D1A4A');
 roundedRect(ctx,leftX,pillY,pillW,pillH,14,'#B8B3FF','#1D1A4A',2.4);
 ctx.fillStyle='#1D1A4A';
 ctx.textAlign='center';
 ctx.fillText(mainPill,leftX+pillW/2,pillY+30);
 ctx.textAlign='left';

 // 右侧醒目日期牌（Sakuga 深墨蓝 + 粉顶条）
 const parsedDate=new Date(`${dateKey}T12:00:00Z`);
 const mm=String(parsedDate.getUTCMonth()+1).padStart(2,'0');
 const dd=String(parsedDate.getUTCDate()).padStart(2,'0');
 const wk=['周日','周一','周二','周三','周四','周五','周六'][parsedDate.getUTCDay()]??'';
 const calW=218,calH=166,calX=cardX+cardW-calW-42,calY=cardY+30;
 roundedRect(ctx,calX+5,calY+5,calW,calH,22,'#B8B3FF');
 roundedRect(ctx,calX,calY,calW,calH,22,'#1D1A4A','#1D1A4A',2);
 ctx.save();
 roundedRectPath(ctx,calX,calY,calW,calH,22);
 ctx.clip();
 ctx.fillStyle='#FF5FA8';
 ctx.fillRect(calX,calY,calW,40);
 ctx.restore();
 ctx.fillStyle='#FFFFFF';
 ctx.font=`800 16px ${FONT_SANS}`;
 ctx.textAlign='center';
 ctx.fillText(`NBA 比赛日 · ${wk}`,calX+calW/2,calY+26);
 ctx.font=`900 44px ${FONT_SANS}`;
 ctx.fillText(`${mm} / ${dd}`,calX+calW/2,calY+96);
 ctx.fillStyle='#DCD8FF';
 ctx.font=`700 15px ${FONT_SANS}`;
 ctx.fillText(`${parsedDate.getUTCFullYear()}年${parsedDate.getUTCMonth()+1}月${parsedDate.getUTCDate()}日`,calX+calW/2,calY+124);
 if(gameCount>0){
  roundedRect(ctx,calX+44,calY+134,calW-88,24,12,'rgba(184,179,255,0.22)');
  ctx.fillStyle='#FFFFFF';
  ctx.font=`700 13px ${FONT_SANS}`;
  ctx.fillText(`当日共 ${gameCount} 场`,calX+calW/2,calY+151);
 }
 ctx.textAlign='left';

 // 4. 明日分数线双卡（极简：前 50 / 前 100）
 if(hasCutoffs){
  const gap=20,boxW=(936-gap)/2,boxX1=72,boxX2=72+boxW+gap;
  roundedRect(ctx,boxX1+4,cutoffY+4,boxW,cutoffH,18,'rgba(255,95,168,0.28)');
  roundedRect(ctx,boxX1,cutoffY,boxW,cutoffH,18,'#FFF0F7','#FF5FA8',2.2);
  ctx.fillStyle='#1D1A4A';
  ctx.font=`800 18px ${FONT_SANS}`;
  ctx.fillText('预计前 50 分数线',boxX1+24,cutoffY+38);
  ctx.fillStyle='#6E6A8A';
  ctx.font=`700 15px ${FONT_SANS}`;
  ctx.fillText(`参考区间 ${Math.round(cutoffs.top50.low)} ~ ${Math.round(cutoffs.top50.high)} 分`,boxX1+24,cutoffY+66);
  ctx.textAlign='right';
  ctx.fillStyle='#FF5FA8';
  ctx.font=`900 40px ${FONT_SANS}`;
  ctx.fillText(`${Number(cutoffs.top50.point).toFixed(1)}`,boxX1+boxW-24,cutoffY+58);
  ctx.textAlign='left';

  roundedRect(ctx,boxX2+4,cutoffY+4,boxW,cutoffH,18,'rgba(184,179,255,0.55)');
  roundedRect(ctx,boxX2,cutoffY,boxW,cutoffH,18,'#F5F3FF','#1D1A4A',2.2);
  ctx.fillStyle='#1D1A4A';
  ctx.font=`800 18px ${FONT_SANS}`;
  ctx.fillText('预计前 100 分数线',boxX2+24,cutoffY+38);
  ctx.fillStyle='#6E6A8A';
  ctx.font=`700 15px ${FONT_SANS}`;
  ctx.fillText(`参考区间 ${Math.round(cutoffs.top100.low)} ~ ${Math.round(cutoffs.top100.high)} 分`,boxX2+24,cutoffY+66);
  ctx.textAlign='right';
  ctx.fillStyle='#1D1A4A';
  ctx.font=`900 40px ${FONT_SANS}`;
  ctx.fillText(`${Number(cutoffs.top100.point).toFixed(1)}`,boxX2+boxW-24,cutoffY+58);
  ctx.textAlign='left';
 }

 // 5. 上下两段绘制器（Part 1 前场 HOT 5 + Part 2 后场 HOT 5，位置名放在各自小标题里）
 const drawHot5Section=({secY,headY,rowStartY,label,enTag,accentBg,accentText,rows})=>{
  // 小标题行
  ctx.font=`900 20px ${FONT_SANS}`;
  const sw=Math.ceil(ctx.measureText(label).width)+36;
  roundedRect(ctx,72+3,secY+3,sw,secTitleH-4,12,'#1D1A4A');
  roundedRect(ctx,72,secY,sw,secTitleH-4,12,accentBg,'#1D1A4A',2.2);
  ctx.fillStyle=accentText;
  ctx.textAlign='center';
  ctx.fillText(label,72+sw/2,secY+27);
  ctx.textAlign='left';
  ctx.fillStyle='#8D88A8';
  ctx.font=`800 14px ${FONT_SANS}`;
  ctx.fillText(enTag,72+sw+16,secY+27);

  // 表头（不显示持有率 %）
  roundedRect(ctx,72,headY,936,tableHeadH,12,'#F2F0FF','#1D1A4A',1.8);
  ctx.fillStyle='#1D1A4A';
  ctx.font=`800 15px ${FONT_SANS}`;
  ctx.fillText('排名',96,headY+25.5);
  ctx.fillText('球员 / 球队 · 对手',210,headY+25.5);
  ctx.textAlign='right';
  const projectedX=840,energyX=974;
  ctx.fillText('预计分',projectedX,headY+25.5);
  ctx.fillText('能量',energyX,headY+25.5);
  ctx.textAlign='left';

  rows.forEach((player,index)=>{
   const y=rowStartY+index*rowHeight,rowCardH=rowHeight-10;
   const isFirst=index===0,isTop3=index<3;
   const rowBg=isFirst?'#FFF0F7':isTop3?'#F8F6FF':'#FFFFFF';
   const rowBorder=isFirst?'#FF5FA8':'#1D1A4A';
   roundedRect(ctx,72,y,936,rowCardH,15,rowBg,rowBorder,isTop3?2.2:1.6);
   if(isFirst)roundedRect(ctx,72,y+12,6,rowCardH-24,3,'#FF5FA8');

   const rankX=92,rankY=y+(rowCardH-38)/2;
   roundedRect(ctx,rankX,rankY,42,38,11,isFirst?'#FF5FA8':isTop3?'#1D1A4A':'#ECE9FF','#1D1A4A',1.8);
   ctx.fillStyle=isTop3?'#FFFFFF':'#1D1A4A';
   ctx.font=`900 18px ${FONT_SANS}`;
   ctx.textAlign='center';
   ctx.fillText(String(index+1).padStart(2,'0'),rankX+21,rankY+25.5);
   ctx.textAlign='left';

   const avatarSize=50,avatarX=148,avatarY=y+(rowCardH-avatarSize)/2;
   ctx.save();
   ctx.beginPath();
   ctx.arc(avatarX+avatarSize/2,avatarY+avatarSize/2,avatarSize/2,0,Math.PI*2);
   ctx.closePath();
   ctx.fillStyle='#F2F0FF';
   ctx.fill();
   ctx.clip();
   if(player.avatarImage){
    const image=player.avatarImage;
    const ratio=Math.max(avatarSize/Math.max(1,image.width),avatarSize/Math.max(1,image.height));
    const drawW=image.width*ratio,drawH=image.height*ratio;
    ctx.drawImage(image,avatarX+(avatarSize-drawW)/2,avatarY+(avatarSize-drawH)/2,drawW,drawH);
   }
   ctx.restore();
   ctx.beginPath();
   ctx.arc(avatarX+avatarSize/2,avatarY+avatarSize/2,avatarSize/2,0,Math.PI*2);
   ctx.strokeStyle='#1D1A4A';
   ctx.lineWidth=2;
   ctx.stroke();
   if(!player.avatarImage){
    ctx.fillStyle='#1D1A4A';
    ctx.font=`800 21px ${FONT_SANS}`;
    ctx.textAlign='center';
    ctx.fillText(String(player.name??'球').slice(0,1),avatarX+avatarSize/2,avatarY+33);
    ctx.textAlign='left';
   }

   const textX=214,maxTextW=500;
   ctx.fillStyle='#1D1A4A';
   ctx.font=`900 21.5px ${FONT_SANS}`;
   ctx.fillText(fitCanvasText(ctx,player.name,maxTextW),textX,y+rowCardH/2-4);
   const metaParts=[player.team,player.opponent?`vs ${player.opponent}`:null].filter(Boolean);
   ctx.fillStyle='#6E6A8A';
   ctx.font=`700 15px ${FONT_SANS}`;
   ctx.fillText(fitCanvasText(ctx,metaParts.join('  ·  ')||'—',maxTextW),textX,y+rowCardH/2+20);

   ctx.textAlign='right';
   ctx.fillStyle='#FF5FA8';
   ctx.font=`900 25px ${FONT_SANS}`;
   ctx.fillText(player.projected==null||!Number.isFinite(Number(player.projected))?'—':Number(player.projected).toFixed(1),projectedX,y+rowCardH/2+9);
   ctx.fillStyle='#1D1A4A';
   ctx.font=`800 21px ${FONT_SANS}`;
   ctx.fillText(player.energy==null?'—':String(player.energy),energyX,y+rowCardH/2+9);
   ctx.textAlign='left';
  });
 };

 drawHot5Section({secY:frontSecY,headY:frontHeadY,rowStartY:frontRowStart,label:'前场 Hot 5 预测',enTag:'FRONTCOURT · TOP 5',accentBg:'#B8B3FF',accentText:'#1D1A4A',rows:shareFront});
 drawHot5Section({secY:backSecY,headY:backHeadY,rowStartY:backRowStart,label:'后场 Hot 5 预测',enTag:'BACKCOURT · TOP 5',accentBg:'#FF5FA8',accentText:'#FFFFFF',rows:shareBack});

 // 6. 底部创作者签名卡
 roundedRect(ctx,76,footerY+5,936,footerH,22,'#B8B3FF');
 roundedRect(ctx,72,footerY,936,footerH,22,'#FFFDF7','#1D1A4A',2.4);
 roundedRect(ctx,72,footerY+26,6,footerH-52,3,'#FF5FA8');

 let sloganX=102;
 if(brandLogo){
  ctx.save();
  ctx.globalCompositeOperation='multiply';
  const logoH=68,logoW=Math.round(logoH*(brandLogo.width/Math.max(1,brandLogo.height)));
  ctx.drawImage(brandLogo,94,footerY+18,logoW,logoH);
  ctx.restore();
  ctx.fillStyle='#B8B3FF';
  ctx.fillRect(94+logoW+14,footerY+26,2,52);
  sloganX=94+logoW+32;
 }

 ctx.fillStyle='#1D1A4A';
 ctx.font=`900 28px ${FONT_SANS}`;
 ctx.fillText('跟着紫葱酱，每日选好将',sloganX,footerY+62);

 ctx.fillStyle='#E6E3FF';
 ctx.fillRect(96,footerY+97,732,1.5);
 const badges=[
  {label:'小红书',fill:'#FFF0F7',border:'#FF5FA8',text:'#E03884'},
  {label:'公众号',fill:'#F2F0FF',border:'#1D1A4A',text:'#1D1A4A'},
  {label:'B站',fill:'#FFF9DB',border:'#1D1A4A',text:'#1D1A4A'},
 ];
 let badgeX=96;
 const badgeY=footerY+112,badgeH=34;
 ctx.font=`800 15px ${FONT_SANS}`;
 badges.forEach(badge=>{
  const bw=Math.ceil(ctx.measureText(badge.label).width)+30;
  roundedRect(ctx,badgeX,badgeY,bw,badgeH,10,badge.fill,badge.border,1.6);
  ctx.fillStyle=badge.text;
  ctx.textAlign='center';
  ctx.fillText(badge.label,badgeX+bw/2,badgeY+22.5);
  ctx.textAlign='left';
  badgeX+=bw+10;
 });
 ctx.fillStyle='#6E6A8A';
 ctx.font=`700 16px ${FONT_SANS}`;
 ctx.fillText('全平台同名「紫葱酱」· 欢迎关注',badgeX+6,badgeY+23);

 if(mascot){
  ctx.save();
  ctx.globalCompositeOperation='multiply';
  ctx.drawImage(mascot,848,footerY+10,144,144);
  ctx.restore();
 }
 return canvas;
}function canvasPng(canvas){return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('图片生成失败，请重试')), 'image/png'));}
function downloadShareImage(blob,fileName){const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=fileName;document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function getLineupShareData(slate){
 if(lineupView==='recommended'){const lineup=slate.recommendationUnavailable?null:slate.lineup;if(!lineup?.players?.length)return null;return {title:'今日推荐阵容',summary:'模型推荐 · 按游戏官方计分规则估算',players:lineup.players,expected:lineup.expected,energy:lineup.energy,formation:lineup.formation??`${lineup.players.filter(p=>p.position==='front').length}前${lineup.players.filter(p=>p.position==='back').length}后`};}
 const entry=lineupStatusByDate.get(slate.dateKey);if(!entry||entry.loading||entry.error||!entry.exists)return null;const ids=(entry.playerIds??[]).map(String),playerMap=new Map([...(slate.players??[]),...(slate.lineup?.players??[])].map(player=>[String(player.id),player])),players=ids.map(id=>playerMap.get(id)??{id,name:`球员 ${id}`});if(!players.length)return null;const knownProjected=players.every(player=>player.projected!=null&&Number.isFinite(Number(player.projected))),knownEnergy=players.every(player=>player.energy!=null&&Number.isFinite(Number(player.energy)));return {title:'每日一阵已提交阵容',summary:'账号已提交 · 球员数据按当前预测展示',players,expected:knownProjected?players.reduce((sum,player)=>sum+Number(player.projected),0):null,energy:knownEnergy?players.reduce((sum,player)=>sum+Number(player.energy),0):null,formation:players.every(player=>['front','back'].includes(player.position))?`${players.filter(p=>p.position==='front').length}前${players.filter(p=>p.position==='back').length}后`:'已提交阵容'};
}
async function copyShareImage(kind,forceFileDownload=false,triggerButton=null){
 const btnMap={
  lineup:['copy-lineup-image','download-lineup-image'],
  value:['copy-value-image','download-value-image'],
  top20:['copy-top20-image','download-top20-image'],
  hot5:['copy-hot5-image','download-hot5-image'],
 };
 const [copyButtonId,downloadButtonId]=btnMap[kind]??btnMap.top20;
 const copyBtn=$(copyButtonId),downloadBtn=$(downloadButtonId);
 const activeBtn=triggerButton??(forceFileDownload?downloadBtn:copyBtn)??copyBtn;
 const siblingButtons=[copyBtn,downloadBtn].filter(Boolean);
 const originalLabel=activeBtn?.textContent??'';
 const slate=state?.slates.find(item=>item.dateKey===selectedDate)??state?.slates?.[0];if(!slate)return toast('当前日期数据尚未加载');
 siblingButtons.forEach(btn=>{btn.disabled=true;});
 if(activeBtn)activeBtn.textContent='正在生成…';
 try{
  let canvas,fileName;
  const gameCount=slate.games?.length??0;
  if(kind==='hot5'){
   const hf=slate.hotForecast;
   const fList=hf?.front??[],bList=hf?.back??[];
   if(!fList.length&&!bList.length)throw new Error('当前比赛日暂无 Hot 5 预测数据');
   const playerMap=new Map((slate.players??[]).map(p=>[String(p.id),p]));
   const mapRows=list=>list.map(item=>{
    const full=playerMap.get(String(item.id))??item;
    return {name:item.name??full.name??item.id,team:team(item.team??full.team),opponent:(item.opponent??full.opponent)?team(item.opponent??full.opponent):'',projected:item.projected,energy:item.energy,avatar:playerHeadshot(full)};
   });
   canvas=await buildHot5ShareCanvas({dateKey:slate.dateKey,gameCount,frontRows:mapRows(fList),backRows:mapRows(bList),cutoffs:hf.cutoffs??null});
   fileName=`紫葱酱BAO5预测-每日Hot5-${slate.dateKey}.png`;
  }else if(kind==='top20'||kind==='value'){
   const isValue=kind==='value',players=isValue?valueCandidatesForSlate(slate):(slate.players??[]).filter(player=>!player.injury?.hardExclude).slice(0,20);if(!players.length)throw new Error(isValue?'当前比赛日暂无能量 20 及以下的有效球员':'当天暂无可推荐候选球员');
   const rows=players.map(player=>({name:player.name??player.englishName??player.id,team:team(player.team),opponent:player.opponent?team(player.opponent):'',position:player.position==='front'?'前场':'后场',projected:isValue?player.projectedValue:player.projected,energy:isValue?player.energyValue:player.energy,valueRatio:player.valueRatio,avatar:playerHeadshot(player)}));
   const imageKind=isValue?'value':'top20';
   const badgeLabel=isValue?'每日 BAO5 性价比球员推荐':'每日 BAO5 候选前 20';
   const tagline='祝你冲刺每日前 50';
   const summary=isValue?'今日性价比球员 · 预计分 ÷ 能量 · 能量 20 及以下':'结合本季状态、首发球权、五位置对位等有关数据 · 按预计分排序';
   canvas=await buildShareCanvas({kind:imageKind,badgeLabel,tagline,dateKey:slate.dateKey,gameCount,summary,rows,metrics:[]});fileName=`紫葱酱BAO5严选-${isValue?'性价比前十':'候选前二十'}-${slate.dateKey}.png`;
  }else{
   const data=getLineupShareData(slate);if(!data)return toast(lineupView==='submitted'?'已提交阵容暂不可用，请稍后再试':'当前没有可导出的推荐阵容');
   const rows=data.players.map(player=>({name:player.name??player.englishName??`球员 ${player.id??''}`,team:team(player.team),opponent:player.opponent?team(player.opponent):'',position:player.position==='front'?'前场':player.position==='back'?'后场':'',projected:player.projected!=null&&Number.isFinite(Number(player.projected))?player.projected:null,energy:player.energy!=null&&Number.isFinite(Number(player.energy))?player.energy:null,avatar:playerHeadshot(player)}));
   canvas=await buildShareCanvas({kind,badgeLabel:data.title,tagline:'祝你冲刺每日前 50',dateKey:slate.dateKey,gameCount,summary:data.summary,rows,metrics:[{label:'预计总分',value:data.expected==null?'—':`${Number(data.expected).toFixed(1)} 分`},{label:'能量消耗',value:data.energy==null?'—':`${data.energy} / 150`},{label:'阵容结构',value:data.formation}]});fileName=`紫葱酱BAO5严选-推荐阵容-${slate.dateKey}.png`;
  }
  const forceDownload=Boolean(forceFileDownload)||new URLSearchParams(window.location.search).get('downloadShare')==='1';
  const blob=await canvasPng(canvas);if(!forceDownload&&navigator.clipboard?.write&&window.ClipboardItem){try{await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);toast('图片已复制，可直接粘贴到群聊');return;}catch(error){downloadShareImage(blob,fileName);toast('浏览器未允许直接复制，图片已下载到本地');return;}}downloadShareImage(blob,fileName);toast(`高清图片已开始下载：${fileName}`);
 }catch(error){toast(error.message??'图片生成失败，请重试');}finally{siblingButtons.forEach(btn=>{btn.disabled=false;});if(activeBtn)activeBtn.textContent=originalLabel;}
}
 $('copy-lineup-image').onclick=e=>copyShareImage('lineup',Boolean(e?.altKey),$('copy-lineup-image'));
 $('copy-top20-image').onclick=e=>copyShareImage('top20',Boolean(e?.altKey),$('copy-top20-image'));
 $('copy-value-image').onclick=e=>copyShareImage('value',Boolean(e?.altKey),$('copy-value-image'));
 $('download-lineup-image').onclick=()=>copyShareImage('lineup',true,$('download-lineup-image'));
 $('download-top20-image').onclick=()=>copyShareImage('top20',true,$('download-top20-image'));
 $('download-value-image').onclick=()=>copyShareImage('value',true,$('download-value-image'));
 if($('copy-hot5-image'))$('copy-hot5-image').onclick=e=>copyShareImage('hot5',Boolean(e?.altKey),$('copy-hot5-image'));
 if($('download-hot5-image'))$('download-hot5-image').onclick=()=>copyShareImage('hot5',true,$('download-hot5-image'));
function renderTop20(slate){
 const allRows=(slate.players??[]).filter(player=>!player.injury?.hardExclude).slice(0,20);
 const pageSize=10;
 const totalPages=Math.max(1,Math.ceil(allRows.length/pageSize));
 window.top20Page=Math.min(Math.max(0,window.top20Page??0),totalPages-1);
 const start=window.top20Page*pageSize;
 const pageRows=allRows.slice(start,start+pageSize);
 $('top20-date').textContent=fmtDate(slate.dateKey);
 $('top20-rows').innerHTML=pageRows.map((player,index)=>`<tr data-player="${player.id}"><td class="top20-rank">${String(start+index+1).padStart(2,'0')}</td><td><div class="table-player top20-player"><img class="avatar" src="${playerHeadshot(player)??''}" alt="" loading="lazy" onerror="this.style.visibility='hidden'"><div><b>${player.name??player.englishName??player.id}</b><span class="pos-inline">${team(player.team)} · ${player.position==='front'?'前场':'后场'}</span></div></div></td><td class="score-cell">${player.projected}</td><td>${player.energy??'—'}</td></tr>`).join('')||'<tr><td colspan="4" class="empty-state">当天暂无可推荐候选球员</td></tr>';
 const label=$('top20-page-label'),prev=$('top20-prev'),next=$('top20-next');
 if(label)label.textContent=allRows.length?`第 ${start+1}–${start+pageRows.length} 名 · 共 ${allRows.length} 人（第 ${window.top20Page+1}/${totalPages} 页）`:'暂无数据';
 if(prev){prev.disabled=window.top20Page<=0;prev.onclick=()=>{if(window.top20Page>0){window.top20Page--;renderTop20(slate);}};}
 if(next){next.disabled=window.top20Page>=totalPages-1;next.onclick=()=>{if(window.top20Page<totalPages-1){window.top20Page++;renderTop20(slate);}};}
 document.querySelectorAll('#top20-rows [data-player]').forEach(element=>element.addEventListener('click',()=>openReason(element.dataset.player,slate)));
}
function valueCandidatesForSlate(slate){return (slate?.players??[]).filter(player=>!player.injury?.hardExclude).map(player=>{const energyValue=Number(player.energy),projectedValue=Number(player.projected);return {...player,energyValue,projectedValue,valueRatio:projectedValue/energyValue};}).filter(player=>player.energyValue>0&&player.energyValue<=20&&Number.isFinite(player.projectedValue)&&player.projectedValue>0&&Number.isFinite(player.valueRatio)).sort((a,b)=>b.valueRatio-a.valueRatio||b.projectedValue-a.projectedValue||a.energyValue-b.energyValue).slice(0,10);}
function renderValueTop10(slate){const rows=valueCandidatesForSlate(slate);$('value-date').textContent=slate?fmtDate(slate.dateKey):'—';$('value-rows').innerHTML=rows.map((player,index)=>`<tr data-player="${player.id}"><td class="top20-rank">${String(index+1).padStart(2,'0')}</td><td><div class="table-player top20-player"><img class="avatar" src="${playerHeadshot(player)??''}" alt="" loading="lazy" onerror="this.style.visibility='hidden'"><div><b>${player.name??player.englishName??player.id}</b><span class="pos-inline">${team(player.team)} · ${player.position==='front'?'前场':'后场'}</span></div></div></td><td class="score-cell">${player.projectedValue.toFixed(1)}</td><td>${player.energyValue}</td><td class="value-cell">${player.valueRatio.toFixed(2)}</td></tr>`).join('')||'<tr><td colspan="5" class="empty-state">下一个比赛日暂无能量 20 及以下的有效候选球员</td></tr>';if(slate)document.querySelectorAll('#value-rows [data-player]').forEach(element=>element.addEventListener('click',()=>openReason(element.dataset.player,slate)));}
function renderHot5Forecast(slate){
 const hf=slate?.hotForecast;
 const dateLabel=slate?fmtDate(slate.dateKey):'—';
 if($('hot5-front-date'))$('hot5-front-date').textContent=dateLabel;
 if($('hot5-back-date'))$('hot5-back-date').textContent=dateLabel;
 const c=hf?.cutoffs;
 if($('hot5-cutoff-50'))$('hot5-cutoff-50').textContent=c?.top50?.point!=null?`${Number(c.top50.point).toFixed(1)} 分`:'—';
 if($('hot5-cutoff-50-range'))$('hot5-cutoff-50-range').textContent=c?.top50?`参考 ${Math.round(c.top50.low)}~${Math.round(c.top50.high)} · ${c.slateTier??''}`:'暂无数据';
 if($('hot5-cutoff-100'))$('hot5-cutoff-100').textContent=c?.top100?.point!=null?`${Number(c.top100.point).toFixed(1)} 分`:'—';
 if($('hot5-cutoff-100-range'))$('hot5-cutoff-100-range').textContent=c?.top100?`参考 ${Math.round(c.top100.low)}~${Math.round(c.top100.high)}`:'暂无数据';

 const playerMap=new Map((slate?.players??[]).map(p=>[String(p.id),p]));
 const renderSide=(pos,tbodyId)=>{
  const tbody=$(tbodyId);
  if(!tbody)return;
  const list=hf?.[pos]??[];
  tbody.innerHTML=list.map((item,idx)=>{
   const full=playerMap.get(String(item.id))??item;
   const pct=Math.max(1,Math.min(100,Math.round(Number(item.predictedPercent??0))));
   const oppText=item.opponent?` vs ${team(item.opponent)}`:'';
   const tagHtml=item.primaryTag?`<span class="hot5-tag">${escapeHtml(item.primaryTag)}</span>`:'';
   return `<tr data-player="${escapeHtml(item.id)}"><td class="top20-rank">${String(idx+1).padStart(2,'0')}</td><td><div class="table-player top20-player"><img class="avatar" src="${playerHeadshot(full)??''}" alt="" loading="lazy" onerror="this.style.visibility='hidden'"><div><b>${escapeHtml(item.name??full.name??item.id)}</b><span class="pos-inline">${escapeHtml(team(item.team??full.team))}${escapeHtml(oppText)}${tagHtml}</span></div></div></td><td class="score-cell">${item.projected!=null?Number(item.projected).toFixed(1):'—'}</td><td>${item.energy??'—'}</td><td class="hot5-own-cell"><div class="hot5-own-wrap"><span class="hot5-own-bar"><i style="width:${pct}%"></i></span><span class="hot5-own-pct">${pct}%</span></div></td></tr>`;
  }).join('')||'<tr><td colspan="5" class="empty-state">当前比赛日暂无 Hot 5 预测数据</td></tr>';
  if(slate)tbody.querySelectorAll('[data-player]').forEach(el=>el.addEventListener('click',()=>openReason(el.dataset.player,slate)));
 };
 renderSide('front','hot5-front-rows');
 renderSide('back','hot5-back-rows');
}function renderTable(slate){const needle=$('filter-name').value.trim().toLowerCase(),teamFilter=$('filter-team').value,opponentFilter=$('filter-opponent').value,sortKey=$('candidate-sort').value;const all=slate.players??[];const fill=(id,values,label)=>{const el=$(id),prev=el.value;el.innerHTML=`<option value="">全部${label}</option>`+values.map(x=>`<option value="${x}">${team(x)}</option>`).join('');if(values.includes(prev))el.value=prev;};fill('filter-team',[...new Set(all.map(p=>p.team).filter(Boolean))].sort(),'球队');fill('filter-opponent',[...new Set(all.map(p=>p.opponent).filter(Boolean))].sort(),'对手');const filtered=all.filter(p=>(!needle||`${p.name??''} ${p.englishName??''}`.toLowerCase().includes(needle))&&(!teamFilter||p.team===teamFilter)&&(!opponentFilter||p.opponent===opponentFilter));const injuryRank=p=>{const x=`${p.injury?.key??''} ${p.injury?.label??''}`.toLowerCase();if(p.injury?.hardExclude||/out|缺阵|doubtful|questionable|出战成疑|存疑|赛前决定/.test(x))return 0;if(p.injury)return 1;return 2;};filtered.sort((a,b)=>Number(b[sortKey]??0)-Number(a[sortKey]??0)||String(a.name??'').localeCompare(String(b.name??''),'zh'));const pageSize=25;window.candidatePage=Math.min(window.candidatePage??0,Math.max(0,Math.ceil(filtered.length/pageSize)-1));const pages=Math.max(1,Math.ceil(filtered.length/pageSize));const pageItems=filtered.slice(window.candidatePage*pageSize,(window.candidatePage+1)*pageSize);$('candidate-status').textContent=`${filtered.length} 名候选 · ${filtered.filter(p=>injuryRank(p)<2).length} 名伤病/状态关注`;$('player-rows').innerHTML=pageItems.map(p=>`<tr data-player="${p.id}"><td><div class="table-player"><img class="avatar" src="${p.headshot??''}" onerror="this.style.visibility='hidden'"><div><b>${p.name??p.englishName??p.id}</b><span class="pos-inline">${team(p.team)} · ${p.position==='front'?'前场':'后场'}</span></div></div></td><td>${team(p.opponent)}</td><td>${p.energy}</td><td>${p.baseScore}</td><td class="score-cell">${p.projected}</td><td>${p.projectedMinutes==null?'—':Number(p.projectedMinutes).toFixed(1)}</td><td class="value-cell">${p.value}</td><td class="${injuryRank(p)<2?'status-watch':'status-good'}">${p.injury?.label??'未列入伤病名单'}</td></tr>`).join('');$('candidate-page-label').textContent=`第 ${window.candidatePage+1} / ${pages} 页 · 显示 ${pageItems.length} 人`;$('candidate-prev').disabled=window.candidatePage===0;$('candidate-next').disabled=window.candidatePage>=pages-1;document.querySelectorAll('#player-rows [data-player]').forEach(el=>el.addEventListener('click',()=>openReason(el.dataset.player,slate)));}

function findTotal(state,g){return g.oddsTotal??'—';}
function buildHistoryTrendSvg(rows){
 const points=(rows??[])
  .filter(r=>r.actualTotal!=null&&Number.isFinite(Number(r.actualTotal)))
  .slice(0,7)
  .reverse()
  .map(r=>({
   date:String(r.dateKey??'').slice(5),
   actual:Number(r.actualTotal),
   predicted:r.lockedRecommendation?.expected!=null&&Number.isFinite(Number(r.lockedRecommendation.expected))?Number(r.lockedRecommendation.expected):null,
  }));
 if(points.length<2)return '';
 const allVals=points.flatMap(p=>[p.actual,p.predicted]).filter(Number.isFinite);
 const lo=Math.min(...allVals),hi=Math.max(...allVals);
 const pad=Math.max(8,(hi-lo)*0.22);
 const minV=Math.max(0,lo-pad),maxV=hi+pad;
 const W=560,H=146,padL=34,padR=22,padT=22,padB=26;
 const x=i=>points.length===1?W/2:padL+i*(W-padL-padR)/(points.length-1);
 const y=v=>padT+(maxV-v)/Math.max(1e-6,maxV-minV)*(H-padT-padB);
 const actualPts=points.map((p,i)=>`${x(i).toFixed(1)},${y(p.actual).toFixed(1)}`).join(' ');
 const areaPts=`${x(0).toFixed(1)},${(H-padB).toFixed(1)} ${actualPts} ${x(points.length-1).toFixed(1)},${(H-padB).toFixed(1)}`;
 const predPoints=points.map((p,i)=>p.predicted!=null?{i,v:p.predicted}:null).filter(Boolean);
 const predPath=predPoints.length>=2?predPoints.map((p,idx)=>`${idx===0?'M':'L'}${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' '):'';
 const midV=(minV+maxV)/2;
 const grids=[maxV-pad*0.35,midV,minV+pad*0.35];
 return `<div class="history-trend-card">
  <div class="history-trend-head">
   <div><small>BACKTEST TREND</small><b>近期回测走势（实际 vs 预测）</b></div>
   <div class="history-trend-legend"><span class="is-actual"><i></i>实际得分</span><span class="is-pred"><i></i>模型预测</span></div>
  </div>
  <svg viewBox="0 0 ${W} ${H}" class="history-trend-svg" role="img" aria-label="近期实际得分与模型预测对比折线图">
   <defs>
    <linearGradient id="histActualGrad" x1="0" y1="0" x2="0" y2="1">
     <stop offset="0%" stop-color="#18864B" stop-opacity="0.22"/>
     <stop offset="100%" stop-color="#18864B" stop-opacity="0.01"/>
    </linearGradient>
   </defs>
   ${grids.map(v=>`<line x1="${padL}" y1="${y(v).toFixed(1)}" x2="${W-padR}" y2="${y(v).toFixed(1)}" class="chart-grid-line"/><text x="${padL-6}" y="${(y(v)+3).toFixed(1)}" text-anchor="end" class="chart-axis-text">${Math.round(v)}</text>`).join('')}
   <polygon points="${areaPts}" fill="url(#histActualGrad)"/>
   ${predPath?`<path d="${predPath}" fill="none" stroke="#D9541E" stroke-width="2" stroke-dasharray="5 4" stroke-linecap="round" stroke-linejoin="round"/>`:''}
   <polyline points="${actualPts}" fill="none" stroke="#18864B" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
   ${predPoints.map(p=>`<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="3.2" fill="var(--card,#FAF7F0)" stroke="#D9541E" stroke-width="1.8"/>`).join('')}
   ${points.map((p,i)=>{
    const cx=x(i).toFixed(1),cy=y(p.actual).toFixed(1);
    const labelY=Math.max(12,y(p.actual)-9).toFixed(1);
    return `<circle cx="${cx}" cy="${cy}" r="3.8" fill="var(--card,#FAF7F0)" stroke="#18864B" stroke-width="2.2"/><text x="${cx}" y="${labelY}" text-anchor="middle" class="chart-val-text is-actual">${p.actual.toFixed(1)}</text><text x="${cx}" y="${H-7}" text-anchor="middle" class="chart-axis-text">${escapeHtml(p.date)}</text>`;
   }).join('')}
  </svg>
 </div>`;
}
function renderHistory(){
 const rows=[...(state.history??[])].sort((a,b)=>b.dateKey.localeCompare(a.dateKey));
 const score=state.dailyScore, analysis=state.topFiveAnalysis??rows.find(x=>x.dateKey===score?.date)?.topFiveAnalysis;
 const hasResult=row=>row.actualTotal!=null&&Number.isFinite(Number(row.actualTotal)), settledRows=rows.filter(hasResult), months=[...new Set(rows.map(x=>x.dateKey.slice(0,7)))], defaultMonth=settledRows[0]?.dateKey.slice(0,7)??months[0]??'', monthSelect=$('history-month'), dateSelect=$('history-date'), priorMonth=monthSelect.value;
 monthSelect.innerHTML=months.map(m=>`<option value="${m}">${m}</option>`).join(''); monthSelect.value=months.includes(priorMonth)?priorMonth:defaultMonth;
 const monthRows=rows.filter(x=>x.dateKey.startsWith(monthSelect.value)), priorDate=dateSelect.value;
 const isDefaultMonth=monthSelect.value===defaultMonth;
 dateSelect.innerHTML=`<option value="">${isDefaultMonth?'最近 5 个已结算比赛日':'整月记录'}</option>`+monthRows.map(x=>`<option value="${x.dateKey}">${x.dateKey}</option>`).join(''); dateSelect.value=monthRows.some(x=>x.dateKey===priorDate)?priorDate:'';
 const selected=dateSelect.value?monthRows.filter(x=>x.dateKey===dateSelect.value):(isDefaultMonth?monthRows.filter(hasResult).slice(0,5):monthRows), showOverview=!dateSelect.value&&isDefaultMonth&&Boolean(score?.date)&&selected.some(x=>x.dateKey===score.date);
 const benchmark=state.topRankBenchmark??{},benchmarkDays=benchmark.days??[],playerLossSummary=state.playerLossSummary??{},nextSlate=state.slates?.[0],nextForecast=nextSlate?.lineup?.expected;
 const forecastGap=Number.isFinite(Number(nextForecast))&&Number.isFinite(Number(benchmark.top50Median))?Number((Number(nextForecast)-Number(benchmark.top50Median)).toFixed(1)):null;
 const benchmarkMap=new Map(benchmarkDays.map(d=>[d.date,Number(d.top50)]));

 const forecastTableStore=window.__forecastTableStore??(window.__forecastTableStore=new Map());
 forecastTableStore.clear();
 const renderForecastRowsHtml=list=>list.map(player=>`<tr class="is-clickable-player" data-player-id="${escapeHtml(player.id)}" data-player-name="${escapeHtml(player.name)}" data-player-team="${escapeHtml(player.team??'')}"><td><b>${escapeHtml(player.name)}</b> <small>${escapeHtml(team(player.team??''))}</small></td><td>${player.hasGame?escapeHtml(team(player.opponent??'未知')):'无赛'}</td><td>${Number(player.predicted).toFixed(1)}</td><td>${player.actual==null?'待结算':Number(player.actual).toFixed(1)}</td><td class="${player.delta==null?'':player.delta>0?'is-under':player.delta<0?'is-over':''}">${player.delta==null?'—':`${player.delta>0?'+':''}${Number(player.delta).toFixed(1)}`}</td></tr>`).join('')||'<tr><td colspan="5" class="empty-state">当前筛选条件下暂无球员</td></tr>';
 const forecastTableHtml=(list,tableKey)=>{
  const key=String(tableKey??`ft-${forecastTableStore.size}`);
  forecastTableStore.set(key,list);
  const activeOnly=list.filter(p=>p.hasGame);
  const hiddenCount=list.length-activeOnly.length;
  const activeTeams=[...new Set(activeOnly.map(p=>p.team).filter(Boolean))].sort();
  const initialRows=(activeOnly.length?activeOnly:list).slice().sort((a,b)=>Number(b.predicted??0)-Number(a.predicted??0));
  return `<div class="forecast-filter-panel" data-ft-key="${escapeHtml(key)}">
   <div class="forecast-filter-bar">
    <input type="search" class="forecast-filter-name" placeholder="搜球员姓名…" aria-label="搜球员姓名">
    <select class="forecast-filter-team" aria-label="按球队筛选"><option value="">全部有赛球队 (${activeTeams.length})</option>${activeTeams.map(t=>`<option value="${escapeHtml(t)}">${escapeHtml(team(t))}</option>`).join('')}</select>
    <select class="forecast-filter-sort" aria-label="排序方式"><option value="pred-desc">预计分：高→低</option><option value="act-desc">实际分：高→低</option><option value="delta-desc">超预期：高→低</option><option value="delta-asc">低预期：低→高</option></select>
    <label class="forecast-only-games"><input type="checkbox" class="forecast-filter-hasgame" checked>仅看有赛${hiddenCount>0?`（已隐 ${hiddenCount} 无赛）`:''}</label>
   </div>
   <div class="forecast-filter-count">当前显示 <b>${initialRows.length}</b> 位球员</div>
   <div class="history-loss-table-wrap"><table class="history-loss-table"><thead><tr><th>球员</th><th>对手</th><th>预计分</th><th>实际分</th><th>实际 − 预测</th></tr></thead><tbody>${renderForecastRowsHtml(initialRows)}</tbody></table></div>
  </div>`;
 };

 const benchmarkCard=benchmarkDays.length?`<div class="history-kpi-card is-target">
  <div class="history-kpi-head"><small>TARGET LINE · 最近 ${benchmarkDays.length} 轮</small>${forecastGap!=null?`<span class="history-kpi-pill ${forecastGap>=0?'is-good':'is-warn'}">今日模型 ${forecastGap>=0?`高于 Top50 +${forecastGap}`:`距 Top50 ${forecastGap}`}</span>`:''}</div>
  <div class="history-kpi-nums">
   <div><small>Top50 中位数</small><strong>${benchmark.top50Median??'—'}<i> 分</i></strong><span>均值 ${benchmark.top50Mean??'—'}</span></div>
   <div><small>Top100 中位数</small><strong>${benchmark.top100Median??'—'}<i> 分</i></strong><span>均值 ${benchmark.top100Mean??'—'}</span></div>
   ${nextForecast!=null?`<div><small>${fmtDate(nextSlate.dateKey)} 模型预期</small><strong class="is-accent">${Number(nextForecast).toFixed(1)}<i> 分</i></strong><span>${nextSlate.lineup?.formation??'5人阵容'}</span></div>`:''}
  </div>
  <div class="history-day-tags">${benchmarkDays.map(day=>`<span>${escapeHtml(fmtDate(day.date))} <b>${Number(day.top50).toFixed(1)}</b></span>`).join('')}</div>
 </div>`:'';

 const playerLossCard=playerLossSummary.count?`<div class="history-kpi-card is-loss">
  <div class="history-kpi-head"><small>PLAYER ACCURACY · 近 ${playerLossSummary.days?.length??0} 日</small><span class="history-kpi-pill">${playerLossSummary.count} 人次样本</span></div>
  <div class="history-kpi-nums">
   <div><small>平均绝对误差 MAE</small><strong>${playerLossSummary.mae}<i> 分</i></strong><span>越低越精准</span></div>
   <div><small>均方根误差 RMSE</small><strong>${playerLossSummary.rmse}<i> 分</i></strong><span>抗大偏差</span></div>
   <div><small>方向偏差 Bias</small><strong class="${Math.abs(Number(playerLossSummary.bias))<=1.5?'is-good':Number(playerLossSummary.bias)>0?'is-good':'is-warn'}">${playerLossSummary.bias>0?'+':''}${playerLossSummary.bias}<i> 分</i></strong><span>实际 − 预测</span></div>
  </div>
 </div>`:`<div class="history-kpi-card is-pending"><div class="history-kpi-head"><small>PLAYER ACCURACY</small><span class="history-kpi-pill">待结算累积</span></div><p class="history-kpi-empty">每日锁定前快照已启用；比赛结算后自动按球员回填误差指标。</p></div>`;

 const trendChartHtml=buildHistoryTrendSvg(settledRows);
 const overviewGrid=(benchmarkCard||playerLossCard)?`<div class="history-overview-grid">${benchmarkCard}${playerLossCard}</div>`:'';
 const upcomingForecastRows=rows.find(row=>row.dateKey===nextSlate?.dateKey)?.playerForecastResults??[];
 const upcomingActiveCount=upcomingForecastRows.filter(p=>p.hasGame).length;
 const upcomingHiddenCount=upcomingForecastRows.length-upcomingActiveCount;
 const upcomingForecastCard=upcomingForecastRows.length?`<section class="history-player-loss is-upcoming"><header><b>下一比赛日全员预测 · ${escapeHtml(fmtDate(nextSlate.dateKey))}</b><span>${upcomingActiveCount} 位有赛球员${upcomingHiddenCount>0?`（已默认隐藏 ${upcomingHiddenCount} 位无赛）`:''} · 点击看走势</span></header><details><summary>展开筛选查看当天有赛球员的对手与预计分</summary>${forecastTableHtml(upcomingForecastRows,`upcoming-${nextSlate.dateKey}`)}</details></section>`:'';
 const todayTopFiveCard=showOverview&&analysis?renderTopFiveBoard({
  title:'今日联赛日榜前五',
  lineups:analysis.topFive??[],
  myPlayers:analysis.ownLineupAvailable?(analysis.selectedPlayers??[]):[],
  myScore:analysis.mine?.score,
  myRank:analysis.mine?.rank,
  compact:false,
 }):'';
 const overview=overviewGrid+trendChartHtml+upcomingForecastCard+todayTopFiveCard;

 const daily=selected.map(x=>{
  const lockedRecommendation=x.lockedRecommendation?.players?.length?x.lockedRecommendation:null;
  const modelPlayers=(lockedRecommendation?.players??[]).map(String);
  const modelNames=(lockedRecommendation?.playerNames?.length?lockedRecommendation.playerNames:modelPlayers).map(player=>typeof player==='object'?(player.name??player.playerName??`球员 ${player.id??''}`):(lockedRecommendation?.playerNames?.length?String(player):`球员 ${player}`));
  const submittedIds=(x.bao5Players??[]).map(String);
  const submittedNames=(x.bao5PlayerNames??[]).map(player=>typeof player==='object'?(player.name??player.playerName??`球员 ${player.id??''}`):player);
  const modelExpected=lockedRecommendation?.expected!=null&&Number.isFinite(Number(lockedRecommendation.expected))?Number(lockedRecommendation.expected):null;
  const actualVal=x.actualTotal!=null&&Number.isFinite(Number(x.actualTotal))?Number(x.actualTotal):null;
  const five=x.topFive,topFiveLineups=five?.lineups??x.topFiveAnalysis?.topFive??[];
  const topFiveNameSet=new Set((five?.commonPicks??[]).map(p=>String(p.name)));
  const deltaValue=actualVal!=null&&modelExpected!=null?Number((actualVal-modelExpected).toFixed(1)):null;
  const scoreDelta=deltaValue==null?'—':`${deltaValue>0?'+':''}${deltaValue.toFixed(1)} 分`;
  const commonPicks=five?.commonPicks?.slice(0,8)??[];
  const loss=x.playerLoss;
  const forecastRows=x.playerForecastResults??[];
  const top50Line=benchmarkMap.get(x.dateKey)??null;
  const leaderScore=topFiveLineups[0]?.score!=null?Number(topFiveLineups[0].score):null;
  const isTop50=x.rank!=null&&Number(x.rank)>0&&Number(x.rank)<=50;
  const cardTone=actualVal==null?'is-pending':(isTop50||(deltaValue!=null&&deltaValue>=0))?'is-beat':'is-miss';

  // 预测 vs 实际可视化对比进度条
  const barMax=Math.max(180,modelExpected??0,actualVal??0,top50Line??0,leaderScore??0)*1.04;
  const pct=v=>v==null?0:Math.max(4,Math.min(100,(v/barMax)*100));
  const barCompareHtml=(modelExpected!=null||actualVal!=null)?`<div class="history-bar-compare">
   ${modelExpected!=null?`<div class="hbar-row"><span>模型预测</span><div class="hbar-track"><i class="hbar-fill is-model" style="width:${pct(modelExpected).toFixed(1)}%"></i></div><b>${modelExpected.toFixed(1)}</b></div>`:''}
   ${actualVal!=null?`<div class="hbar-row"><span>实际得分</span><div class="hbar-track"><i class="hbar-fill is-actual" style="width:${pct(actualVal).toFixed(1)}%"></i></div><b>${actualVal.toFixed(1)}</b></div>`:''}
   ${top50Line!=null?`<div class="hbar-row"><span>Top50 线</span><div class="hbar-track"><i class="hbar-fill is-top50" style="width:${pct(top50Line).toFixed(1)}%"></i></div><b>${top50Line.toFixed(1)}</b></div>`:''}
  </div>`:'';

  const activeForecastCount=forecastRows.filter(p=>p.hasGame).length;
  const playerLossHtml=forecastRows.length?`<section class="history-player-loss"><header><b>NBA 球员逐日预测与误差</b><span>${loss?.count?`${loss.count} 位有效预测 · MAE ${loss.mae} · RMSE ${loss.rmse} · 偏差 ${loss.bias>0?'+':''}${loss.bias}`:'比赛尚未结算，误差待回填'}</span></header><details><summary>展开筛选当天 ${activeForecastCount} 位有赛球员记录（点击看近期走势）</summary>${forecastTableHtml(forecastRows,`day-${x.dateKey}`)}</details></section>`:x.settled===true?`<section class="history-player-loss is-pending"><b>逐球员预测损失</b><span>此日期没有历史球员级锁定预测，无法还原。</span></section>`:'';
  const modelBase=lockedRecommendation?(lockedRecommendation.source==='user-reported'?'用户确认的 23:00 推荐 · 预期分未留存':(lockedRecommendation.source==='submitted-lineup-backfill'?`账号阵容 · ${shortTimestamp(lockedRecommendation.sourceUpdateAt)} · 无预测值`:`锁定前最后记录 · ${formatTimestamp(lockedRecommendation.sourceUpdateAt)}`)):'锁定前模型快照缺失';
  const modelLabel=lockedRecommendation?.stale?`${modelBase} · ⚠ 早于 DDL ${lockedRecommendation.staleHours??'?'} 小时`:modelBase;
  const changeLogs=(x.updates??[]).filter(u=>u?.changeLog?.added?.length||u?.changeLog?.removed?.length).map(u=>({...u.changeLog,at:u.at??u.changeLog.at,mode:u.mode}));
  const changeLogHtml=changeLogs.length?`<section class="history-player-loss"><header><b>阵容变动思考轨迹</b><span>记录 ${changeLogs.length} 次换人决策</span></header><details><summary>查看每次换入 / 放弃球员及模型判断原因</summary><div class="history-change-list">${changeLogs.map(cl=>`<div class="history-change-item"><div class="history-change-head"><b>${escapeHtml(shortTimestamp(cl.at))}</b><span>${escapeHtml(cl.trigger??'更新')}</span><em class="${Number(cl.netDelta)>=0?'is-pos':'is-neg'}">总预期 ${cl.netDelta>=0?'+':''}${escapeHtml(cl.netDelta)} 分</em></div><div class="history-change-add">＋ 换入：${(cl.added??[]).map(p=>`${escapeHtml(p.name)}（${escapeHtml(p.energy)}能量/${escapeHtml(p.projected)}分 · ${escapeHtml(p.keyReason)}）`).join('；')||'无'}</div><div class="history-change-rem">－ 放弃：${(cl.removed??[]).map(p=>`${escapeHtml(p.name)}（${escapeHtml(p.energy??'—')}能量/${escapeHtml(p.projected)}分 · ${escapeHtml(p.keyReason)}）`).join('；')||'无'}</div></div>`).join('')}</div></details></section>`:'';

  const summaryFlow=actualVal!=null
   ?`${modelExpected!=null?`<span class="history-sum-flow">预 ${modelExpected.toFixed(1)} → </span>`:''}<strong class="history-sum-actual">${actualVal.toFixed(1)}<small> 分</small></strong>${deltaValue!=null?`<span class="history-sum-delta ${deltaValue>=0?'is-pos':'is-neg'}">${deltaValue>=0?'+':''}${deltaValue.toFixed(1)}</span>`:''}${x.rank!=null?`<span class="history-sum-rank ${isTop50?'is-top50':''}">${isTop50?'🏆 ':''}第 ${escapeHtml(x.rank)} 名</span>`:''}`
   :`<span class="history-sum-pending">${modelExpected!=null?`预计 ${modelExpected.toFixed(1)} 分 · `:''}等待赛果</span>`;

  return `<details class="history-day ${cardTone}"><summary><span class="history-summary-date"><span class="history-date-badge"><b>${escapeHtml(fmtDate(x.dateKey))}</b><small>${escapeHtml(x.dateKey.slice(0,4))}</small></span><span class="history-date-meta"><b>${escapeHtml(x.dateKey)}</b><i>${modelPlayers.length} 人 · ${escapeHtml(lockedRecommendation?.formation??'模型阵容')}</i></span></span><span class="history-summary-result">${summaryFlow}<em>⌄</em></span></summary><div class="history-day-body">
   ${barCompareHtml}
   <div class="history-score-grid"><div class="history-metric is-model"><small>锁定前模型预测</small><b>${modelExpected!=null?`${escapeHtml(modelExpected.toFixed(1))}<i> 分</i>`:'—'}</b></div><div class="history-metric is-actual"><small>实际得分</small><b>${actualVal!=null?`${actualVal.toFixed(1)}<i> 分</i>`:'待结算'}</b></div><div class="history-metric is-delta ${deltaValue!=null?(deltaValue>=0?'is-pos':'is-neg'):''}"><small>预测误差</small><b>${scoreDelta}</b></div><div class="history-metric is-rank ${isTop50?'is-top50':''}"><small>日榜排名</small><b>${x.rank!=null?`第 ${escapeHtml(x.rank)}<i> / ${escapeHtml(x.rankTotal??'—')}</i>`:'—'}</b></div></div>
   <div class="history-lineup-grid"><section class="history-lineup-block is-predicted"><small>${escapeHtml(modelLabel)}</small><div class="history-name-chips">${renderHistoryNameChips(modelNames,'无 DDL 前模型快照',modelPlayers,topFiveNameSet)}</div></section><section class="history-lineup-block is-submitted"><small>BAO5 已提交</small><div class="history-name-chips">${renderHistoryNameChips(submittedNames,'暂无提交记录',submittedIds,topFiveNameSet)}</div></section></div>
   ${changeLogHtml}
   ${playerLossHtml}
   ${topFiveLineups.length?renderTopFiveBoard({
    title:'日榜前五阵容',
    lineups:topFiveLineups,
    myPlayers:submittedNames.length?submittedNames.map((name,i)=>({id:submittedIds[i]??'',name})):modelNames.map((name,i)=>({id:modelPlayers[i]??'',name})),
    myScore:actualVal,
    myRank:x.rank,
    compact:true,
   }):''}
  </div></details>`;
 }).join('');
 $('history-list').innerHTML=overview+daily||'<div class="empty-state">这个月份还没有逐日记录。</div>';
 $('calibration-label').textContent=`五人阵容校准参考：${Number(state.calibrationFactor??1).toFixed(3)}（只对照阵容总分，不乘到逐球员预测）`;
 monthSelect.onchange=()=>{dateSelect.value='';renderHistory();}; dateSelect.onchange=()=>renderHistory();
}
function renderHistoryNameChips(names,emptyLabel,ids=[],topFiveNameSet=new Set()){
 return names.length?names.map((name,idx)=>{
  const id=ids[idx]??'';
  const hit=topFiveNameSet.has(name);
  return `<span class="is-clickable-player ${hit?'is-top5-hit':''}" data-player-id="${escapeHtml(id)}" data-player-name="${escapeHtml(name)}" title="${hit?'同时入选当日日榜前五 · ':''}点击查看该球员近期比赛趋势">${hit?'<i>★</i> ':''}${escapeHtml(name)}</span>`;
 }).join(''):`<span class="is-empty">${escapeHtml(emptyLabel)}</span>`;
}
function extractLineupPlayers(lineup){
 if(Array.isArray(lineup?.players)&&lineup.players.length){
  return lineup.players.map(p=>({
   id:String(p.id??p.playerId??''),
   name:String(p.name??p.playerName??`球员 ${p.id??''}`),
   score:p.score!=null&&Number.isFinite(Number(p.score))?Number(p.score):null,
  }));
 }
 const rawIds=(lineup?.playerIds??[]).map(String);
 const rawNames=(lineup?.playerNames??[]).map(n=>typeof n==='object'?(n.name??n.playerName??'未知球员'):String(n));
 const scores=lineup?.playerScores??lineup?.scores??{};
 const len=Math.max(rawIds.length,rawNames.length);
 return Array.from({length:len},(_,i)=>{
  const id=rawIds[i]??'';
  const name=rawNames[i]||(id?`球员 ${id}`:'未知球员');
  const rawScore=id&&scores[id]!=null?Number(scores[id]):null;
  return {id,name,score:rawScore!=null&&Number.isFinite(rawScore)?rawScore:null};
 });
}
function renderTopFiveBoard({title='日榜前五阵容',lineups=[],myPlayers=[],myScore=null,myRank=null,compact=false}){
 if(!Array.isArray(lineups)||!lineups.length)return '';
 const total=lineups.length;
 const consensusMin=total>=4?3:2;
 const myIdSet=new Set((myPlayers??[]).map(p=>String(p?.id??'')).filter(Boolean));
 const myNameSet=new Set((myPlayers??[]).map(p=>String(p?.name??'')).filter(Boolean));
 const isMinePlayer=p=>(p.id&&myIdSet.has(String(p.id)))||(p.name&&myNameSet.has(String(p.name)));

 // 统计前五每个球员的出现频次
 const freqMap=new Map();
 const parsedLineups=lineups.map(lineup=>{
  const players=extractLineupPlayers(lineup);
  for(const p of players){
   const key=p.id||p.name;
   const prev=freqMap.get(key)??{id:p.id,name:p.name,count:0,score:p.score};
   prev.count+=1;
   if(prev.score==null&&p.score!=null)prev.score=p.score;
   freqMap.set(key,prev);
  }
  return {lineup,players};
 });
 const getCount=p=>(freqMap.get(p.id||p.name)?.count??1);
 const topPicks=[...freqMap.values()].sort((a,b)=>b.count-a.count||(b.score??0)-(a.score??0)||a.name.localeCompare(b.name,'zh'));
 const consensusPicks=topPicks.filter(p=>p.count>=consensusMin);
 const hotPicks=topPicks.filter(p=>p.count>=2).slice(0,8);
 const leaderScore=lineups[0]?.score!=null&&Number.isFinite(Number(lineups[0].score))?Number(lineups[0].score):null;
 const scoreGap=leaderScore!=null&&myScore!=null&&Number.isFinite(Number(myScore))?Number((Number(myScore)-leaderScore).toFixed(1)):null;
 const myHitAny=myPlayers.filter(p=>freqMap.has(String(p.id||p.name))||topPicks.some(x=>x.name===p.name)).length;
 const myHitConsensus=consensusPicks.filter(p=>isMinePlayer(p)).length;

 const compareHtml=(myPlayers.length||hotPicks.length)?`<div class="t5-compare">
  ${myPlayers.length?`<div class="t5-compare-row">
   <div class="t5-compare-label">
    <b>我的阵容比对</b>
    <span>${myScore!=null&&Number.isFinite(Number(myScore))?`${Number(myScore).toFixed(1)} 分`:''}${myRank!=null&&Number(myRank)>0?` · 第 ${myRank} 名`:''}${scoreGap!=null?` · 距榜首 ${scoreGap>=0?'+':''}${scoreGap}`:''} · 命中前五 ${myHitAny}/${myPlayers.length} 人${consensusPicks.length?`（共识 ${myHitConsensus}/${consensusPicks.length}）`:''}</span>
   </div>
   <div class="t5-chips">${myPlayers.map(p=>{
    const hit=topPicks.find(x=>(p.id&&x.id===String(p.id))||x.name===p.name);
    const cnt=hit?.count??0;
    const isCons=cnt>=consensusMin;
    const cls=isCons?'is-both':cnt>0?'is-mine':'is-muted';
    const tag=cnt===total?'✓ 全员':cnt>0?`✓ ${cnt}/${total}`:'未进前五';
    return `<span class="t5-chip is-clickable-player ${cls}" data-player-id="${escapeHtml(p.id??'')}" data-player-name="${escapeHtml(p.name)}">${escapeHtml(p.name)}<em>${tag}</em></span>`;
   }).join('')}</div>
  </div>`:''}
  ${hotPicks.length?`<div class="t5-compare-row">
   <div class="t5-compare-label"><b>前五高频共识</b><span>${consensusPicks.length?`≥${consensusMin}/${total} 人选择为共识核心`:'前五共选分布'}</span></div>
   <div class="t5-chips">${hotPicks.map(p=>{
    const mine=isMinePlayer(p);
    const isAll=p.count===total;
    const isCons=p.count>=consensusMin;
    const cls=mine&&isCons?'is-both':mine?'is-mine':isCons?'is-consensus':'';
    const tag=isAll?`🔥 ${p.count}/${total} 必选`:`${isCons?'🔥 ':''}${p.count}/${total}${mine?' ✓':''}`;
    return `<span class="t5-chip is-clickable-player ${cls}" data-player-id="${escapeHtml(p.id??'')}" data-player-name="${escapeHtml(p.name)}">${escapeHtml(p.name)}<em>${tag}</em></span>`;
   }).join('')}</div>
  </div>`:''}
 </div>`:'';

 const cardsHtml=parsedLineups.map(({lineup,players},idx)=>{
  const rank=Number(lineup.rank??(idx+1));
  const overlap=myPlayers.length?players.filter(isMinePlayer).length:null;
  const isChamp=rank===1&&total%2===1;
  return `<div class="t5-card ${isChamp?'is-champ':''}">
   <div class="t5-card-head">
    <span class="t5-rank ${rank===1?'is-first':''}">${String(rank).padStart(2,'0')}</span>
    <b class="t5-user">${escapeHtml(lineup.displayName??lineup.name??'榜单玩家')}</b>
    ${overlap!=null?`<span class="t5-overlap ${overlap>0?'is-hit':''}">同选 ${overlap}/5</span>`:''}
    <strong class="t5-score">${Number(lineup.score??0).toFixed(1)}<i> 分</i></strong>
   </div>
   <div class="t5-chips">${players.map(p=>{
    const cnt=getCount(p);
    const isCons=cnt>=consensusMin;
    const isAll=cnt===total;
    const mine=isMinePlayer(p);
    const cls=mine&&isCons?'is-both':mine?'is-mine':isCons?'is-consensus':'';
    const badge=mine&&isCons?(isAll?'✓🔥必选':`✓🔥${cnt}/${total}`):mine?'✓同选':isAll?'🔥全选':isCons?`🔥${cnt}/${total}`:'';
    const scoreTxt=p.score!=null&&p.score>0?`<small>${p.score.toFixed(1)}</small>`:'';
    return `<span class="t5-chip is-clickable-player ${cls}" data-player-id="${escapeHtml(p.id??'')}" data-player-name="${escapeHtml(p.name)}" title="前五共 ${cnt}/${total} 人选择${mine?' · 与我的阵容吻合':''} · 点击查看近期表现">${escapeHtml(p.name)}${scoreTxt}${badge?`<em>${badge}</em>`:''}</span>`;
   }).join('')||'<span class="is-empty">阵容未公开</span>'}</div>
  </div>`;
 }).join('');

 return `<section class="t5-board ${compact?'is-compact':''}">
  <header class="t5-header">
   <div class="t5-title-group"><b>${escapeHtml(title)}</b><small>${total} 份公开阵容</small></div>
   <div class="t5-legend">
    <span><i class="t5-dot is-both"></i>双命中</span>
    <span><i class="t5-dot is-mine"></i>与我吻合</span>
    <span><i class="t5-dot is-consensus"></i>前五共识</span>
   </div>
  </header>
  ${compareHtml}
  <div class="t5-grid">${cardsHtml}</div>
 </section>`;
}

// ── 全局球员详情弹窗：顶部近期得分折线趋势图 + 近期逐场统计表 + 模型依据 ──
const playerLogsClientCache=new Map();
let playerDetailSeq=0;

function findPlayerInState(id,name=null,preferredSlate=null){
 const sid=id!=null&&String(id).trim()!==''?String(id).trim():null;
 const sname=name!=null&&String(name).trim()!==''?String(name).trim():null;
 const slates=[...(preferredSlate?[preferredSlate]:[]),...(state?.slates??[]).filter(s=>s!==preferredSlate)];
 if(sid){
  for(const s of slates){
   const hit=s?.players?.find(x=>String(x.id)===sid)??s?.lineup?.players?.find(x=>String(x.id)===sid);
   if(hit)return {player:hit,slate:s};
  }
 }
 if(sname){
  for(const s of slates){
   const hit=s?.players?.find(x=>x.name===sname||x.englishName===sname)??s?.lineup?.players?.find(x=>x.name===sname||x.englishName===sname);
   if(hit)return {player:hit,slate:s};
  }
 }
 return {player:null,slate:preferredSlate??state?.slates?.find(s=>s.dateKey===selectedDate)??state?.slates?.[0]??null};
}

function renderPlayerTrendSvg(games,projectedScore=null){
 const chrono=[...(games??[])].slice(0,10).reverse();
 if(!chrono.length)return '<div class="player-logs-empty">暂无本赛季常规赛逐场记录</div>';
 const vals=chrono.map(g=>Number(g.fantasy)).filter(Number.isFinite);
 const histPreds=chrono.map((g,i)=>({i,v:g.predicted!=null&&Number.isFinite(Number(g.predicted))?Number(g.predicted):null})).filter(p=>p.v!=null);
 const avg=vals.reduce((a,b)=>a+b,0)/vals.length;
 const refVals=[...vals,...histPreds.map(p=>p.v),avg,...(Number.isFinite(Number(projectedScore))?[Number(projectedScore)]:[])];
 const lo=Math.min(...refVals),hi=Math.max(...refVals);
 const pad=Math.max(5,(hi-lo)*0.22);
 const minV=Math.max(0,lo-pad),maxV=hi+pad;
 const W=640,H=208,padL=36,padR=24,padT=28,padB=40;
 const x=i=>chrono.length===1?W/2:padL+i*(W-padL-padR)/(chrono.length-1);
 const y=v=>padT+(maxV-v)/Math.max(1e-6,maxV-minV)*(H-padT-padB);
 const pts=chrono.map((g,i)=>`${x(i).toFixed(1)},${y(g.fantasy).toFixed(1)}`).join(' ');
 const area=`${x(0).toFixed(1)},${(H-padB).toFixed(1)} ${pts} ${x(chrono.length-1).toFixed(1)},${(H-padB).toFixed(1)}`;
 const histPredPath=histPreds.length>=2?histPreds.map((p,idx)=>`${idx===0?'M':'L'}${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' '):'';
 const gridTicks=[maxV-pad*0.35,(minV+maxV)/2,minV+pad*0.35];
 const avgY=y(avg).toFixed(1);
 const hasProj=projectedScore!=null&&Number.isFinite(Number(projectedScore))&&Number(projectedScore)>0;
 const projY=hasProj?y(Number(projectedScore)).toFixed(1):null;
 return `<div class="player-trend-legend">
  <span class="is-score"><i></i>实际 BAO5 分</span>
  ${histPreds.length?`<span class="is-hist-pred"><i></i>当日预测分</span>`:''}
  <span class="is-avg"><i></i>近 ${chrono.length} 场均 ${avg.toFixed(1)}</span>
  ${hasProj?`<span class="is-proj"><i></i>下场预计 ${Number(projectedScore).toFixed(1)}</span>`:''}
 </div>
 <svg viewBox="0 0 ${W} ${H}" class="player-trend-svg" role="img" aria-label="球员最近比赛 BAO5 得分趋势折线图">
  <defs>
   <linearGradient id="playerScoreGrad" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stop-color="#FF5FA8" stop-opacity="0.24"/>
    <stop offset="100%" stop-color="#FF5FA8" stop-opacity="0.01"/>
   </linearGradient>
  </defs>
  ${gridTicks.map(v=>`<line x1="${padL}" y1="${y(v).toFixed(1)}" x2="${W-padR}" y2="${y(v).toFixed(1)}" class="chart-grid-line"/><text x="${padL-7}" y="${(y(v)+3).toFixed(1)}" text-anchor="end" class="chart-axis-text">${Math.round(v)}</text>`).join('')}
  <line x1="${padL}" y1="${avgY}" x2="${W-padR}" y2="${avgY}" class="player-ref-line is-avg"/>
  ${hasProj?`<line x1="${padL}" y1="${projY}" x2="${W-padR}" y2="${projY}" class="player-ref-line is-proj"/>`:''}
  <polygon points="${area}" fill="url(#playerScoreGrad)"/>
  ${histPredPath?`<path d="${histPredPath}" fill="none" stroke="#7B73F0" stroke-width="2.1" stroke-dasharray="5 4" stroke-linecap="round" stroke-linejoin="round"/>`:''}
  <polyline points="${pts}" fill="none" stroke="#FF5FA8" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
  ${histPreds.map(p=>`<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="3.4" fill="var(--card,#FFFDF7)" stroke="#7B73F0" stroke-width="2"/>`).join('')}
  ${chrono.map((g,i)=>{
   const cx=x(i).toFixed(1),cy=y(g.fantasy).toFixed(1);
   const valY=Math.max(14,y(g.fantasy)-10).toFixed(1);
   const oppLabel=g.opponent&&g.opponent!=='—'?team(g.opponent):'';
   return `<g class="player-trend-point">
    <circle cx="${cx}" cy="${cy}" r="4.5" fill="var(--card,#FFFDF7)" stroke="#FF5FA8" stroke-width="2.4"/>
    <text x="${cx}" y="${valY}" text-anchor="middle" class="player-point-val">${Number(g.fantasy).toFixed(1)}</text>
    <text x="${cx}" y="${H-20}" text-anchor="middle" class="chart-axis-text">${escapeHtml(g.date.slice(5))}</text>
    <text x="${cx}" y="${H-6}" text-anchor="middle" class="chart-axis-sub">${escapeHtml(oppLabel||g.opponent||'')}</text>
   </g>`;
  }).join('')}
 </svg>`;
}

function renderPlayerRecentSection(games,projectedScore=null,source=''){
 if(!Array.isArray(games)||!games.length){
  return '<div class="player-recent-panel"><div class="player-recent-head"><b>近期比赛走势</b><span>暂无本赛季逐场统计</span></div><div class="player-logs-empty">该球员本赛季暂无已出场的常规赛比赛记录。</div></div>';
 }
 const list=games.slice(0,10);
 const scores=list.map(g=>Number(g.fantasy)).filter(Number.isFinite);
 const mins=list.map(g=>Number(g.minutes)).filter(Number.isFinite);
 const avg=scores.reduce((a,b)=>a+b,0)/Math.max(1,scores.length);
 const max=Math.max(...scores),min=Math.min(...scores);
 const avgMin=mins.length?(mins.reduce((a,b)=>a+b,0)/mins.length):null;
 const last3=scores.slice(0,3);
 const last3Avg=last3.length?last3.reduce((a,b)=>a+b,0)/last3.length:null;
 const trendDelta=last3Avg!=null&&scores.length>=4?Number((last3Avg-avg).toFixed(1)):null;
 const trendClass=trendDelta==null?'':trendDelta>=1.5?'is-up':trendDelta<=-1.5?'is-down':'is-flat';
 const trendText=trendDelta==null?'—':`${trendDelta>0?'↑ +':trendDelta<0?'↓ ':'→ '}${Math.abs(trendDelta).toFixed(1)}`;
 return `<section class="player-recent-panel">
  <div class="player-recent-head">
   <div><small>RECENT FORM · 近 ${list.length} 场</small><b>近期 BAO5 得分趋势</b></div>
   <span class="player-recent-source">${source==='live-bao5'?'BAO5 实时逐场':'本地赛季缓存'}</span>
  </div>
  <div class="player-recent-kpis">
   <div><small>近 ${list.length} 场均分</small><b>${avg.toFixed(1)}</b></div>
   <div><small>最高 / 最低</small><b>${max.toFixed(1)} <i class="is-dim">/ ${min.toFixed(1)}</i></b></div>
   <div><small>场均时间</small><b>${avgMin!=null?`${avgMin.toFixed(1)}<i> 分</i>`:'—'}</b></div>
   <div><small>近 3 场走势</small><b class="${trendClass}">${trendText}</b></div>
  </div>
  <div class="player-trend-wrap">${renderPlayerTrendSvg(list,projectedScore)}</div>
  <div class="player-logs-table-wrap">
   <table class="player-logs-table">
    <thead><tr><th>日期</th><th>对手</th><th>时间</th><th>得分</th><th>篮板</th><th>助攻</th><th>抢断</th><th>盖帽</th><th>失误</th><th class="is-score">实际分</th><th class="is-pred">当日预测</th><th class="is-delta">差值</th></tr></thead>
    <tbody>${list.map(g=>{
     const oppName=g.opponentCn||team(g.opponent)||g.opponent||'—';
     const resBadge=g.result?`<i class="game-res ${g.result==='W'?'is-win':'is-loss'}">${g.result==='W'?'胜':'负'}</i>`:'';
     const isHot=Number(g.fantasy)>=avg*1.15;
     const predVal=g.predicted!=null&&Number.isFinite(Number(g.predicted))?Number(g.predicted):null;
     const deltaVal=predVal!=null?Number((Number(g.fantasy)-predVal).toFixed(1)):null;
     const deltaCls=deltaVal==null?'':deltaVal>=0?'is-pos':'is-neg';
     return `<tr>
      <td>${escapeHtml(g.date.slice(5))}</td>
      <td>${resBadge}${escapeHtml(oppName)}</td>
      <td>${g.minutes!=null?`${g.minutes}'`:'—'}</td>
      <td>${g.points}</td>
      <td>${g.rebounds}</td>
      <td>${g.assists}</td>
      <td>${g.steals}</td>
      <td>${g.blocks}</td>
      <td>${g.turnovers}</td>
      <td class="is-score ${isHot?'is-hot':''}">${Number(g.fantasy).toFixed(1)}</td>
      <td class="is-pred">${predVal!=null?predVal.toFixed(1):'—'}</td>
      <td class="is-delta ${deltaCls}">${deltaVal!=null?`${deltaVal>0?'+':''}${deltaVal.toFixed(1)}`:'—'}</td>
     </tr>`;
    }).join('')}</tbody>
   </table>
  </div>
 </section>`;
}

const REASON_SIGNAL_ICONS={
 base:`<svg viewBox="0 0 24 24" width="20" height="20"><rect x="3" y="11" width="4.2" height="9.5" rx="1.5" fill="#B8B3FF" stroke="#1D1A4A" stroke-width="1.9"/><rect x="9.9" y="6.5" width="4.2" height="14" rx="1.5" fill="#FF5FA8" stroke="#1D1A4A" stroke-width="1.9"/><rect x="16.8" y="3.5" width="4.2" height="17" rx="1.5" fill="#FFE680" stroke="#1D1A4A" stroke-width="1.9"/></svg>`,
 matchup:`<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="8.5" fill="#B8B3FF" stroke="#1D1A4A" stroke-width="1.9"/><circle cx="12" cy="12" r="4.2" fill="#FFFDF7" stroke="#1D1A4A" stroke-width="1.8"/><circle cx="12" cy="12" r="1.7" fill="#FF5FA8"/></svg>`,
 recent:`<svg viewBox="0 0 24 24" width="20" height="20"><path d="M3.5 16.5l5.2-5.2 3.8 3.6 7.5-8" fill="none" stroke="#FF5FA8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="20" cy="6.9" r="2.5" fill="#FFE680" stroke="#1D1A4A" stroke-width="1.7"/></svg>`,
 clock:`<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="8.5" fill="#F1EFFF" stroke="#1D1A4A" stroke-width="1.9"/><path d="M12 7.2V12l3.4 2.2" fill="none" stroke="#1D1A4A" stroke-width="2.1" stroke-linecap="round"/></svg>`,
 b2b:`<svg viewBox="0 0 24 24" width="20" height="20"><rect x="3.5" y="7" width="15" height="10" rx="2.5" fill="#FFE680" stroke="#1D1A4A" stroke-width="1.9"/><path d="M20.5 10v4" stroke="#1D1A4A" stroke-width="2.2" stroke-linecap="round"/><path d="M11.5 9l-2.2 3.2h3l-1.8 3" fill="none" stroke="#1D1A4A" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
 takeover:`<svg viewBox="0 0 24 24" width="20" height="20"><path d="M13.2 2.8L5.5 13.4h5.8l-.9 7.8 8.1-11.2h-5.8Z" fill="#FF5FA8" stroke="#1D1A4A" stroke-width="1.9" stroke-linejoin="round"/></svg>`,
 odds:`<svg viewBox="0 0 24 24" width="20" height="20"><rect x="4" y="4" width="16" height="16" rx="4" fill="#B8B3FF" stroke="#1D1A4A" stroke-width="1.9"/><circle cx="8.8" cy="8.8" r="1.5" fill="#1D1A4A"/><circle cx="15.2" cy="15.2" r="1.5" fill="#1D1A4A"/><circle cx="12" cy="12" r="1.5" fill="#FF5FA8"/></svg>`,
 health:`<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 20.2s-7.2-4.4-7.2-10A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7.2 3.2c0 5.6-7.2 10-7.2 10Z" fill="#9AE6C2" stroke="#1D1A4A" stroke-width="1.9" stroke-linejoin="round"/></svg>`,
 minutes:`<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="11" cy="12.5" r="7.5" fill="#B8B3FF" stroke="#1D1A4A" stroke-width="1.9"/><path d="M11 8.5v4l2.6 1.6M18.5 4.5v4M16.5 6.5h4" fill="none" stroke="#1D1A4A" stroke-width="2" stroke-linecap="round"/></svg>`,
 usage:`<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="8.5" fill="#FF5FA8" stroke="#1D1A4A" stroke-width="1.9"/><path d="M4.5 10.5c4.8-2 10.2-1.8 15 1M5.5 15.2c4.4-2.3 9.4-2.3 13 0M11.8 3.8c-1.4 5.5-1.4 11 0 16.4" fill="none" stroke="#1D1A4A" stroke-width="1.7"/></svg>`,
 crowd:`<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 3.2l2.5 5 5.5.8-4 3.9.9 5.5L12 15.8l-4.9 2.6.9-5.5-4-3.9 5.5-.8Z" fill="#FFE680" stroke="#1D1A4A" stroke-width="1.9" stroke-linejoin="round"/></svg>`,
 shield:`<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 3.2l7 3v5.2c0 4.4-2.9 8-7 9.2-4.1-1.2-7-4.8-7-9.2V6.2Z" fill="#F1EFFF" stroke="#1D1A4A" stroke-width="1.9"/></svg>`,
};

function fmtSignedPct(ratio){
 if(!Number.isFinite(ratio))return {label:'中性 0%',tone:'neutral',bar:6};
 const pct=ratio*100;
 if(Math.abs(pct)<0.15)return {label:'中性 0%',tone:'neutral',bar:6};
 const sign=pct>0?'+':'';
 return {
  label:`${sign}${Math.abs(pct)>=10?Math.round(pct):pct.toFixed(1)}%`,
  tone:pct>0?'pos':'neg',
  bar:Math.min(100,Math.max(12,Math.round(Math.abs(pct)*4.2))),
 };
}

function decoratePlayerReason(text,index,p){
 const sc=p?.scoreComponents??{};
 const base=Number(p?.baseScore??sc.observedCurrentAverage??0);
 const rW=Math.round(Number(sc.recentWeight??0.3)*100);
 const hW=Math.round(Number(sc.historyWeight??0.12)*100);
 const mW=Math.round(Number(sc.matchupWeight??0.04)*100);
 const baseW=Math.max(0,100-(sc.recentSignal!=null?rW:0)-(sc.historySignal!=null?hW:0));

 if(text.startsWith('球员基准')){
  const histDelta=(base>0&&sc.historySignal!=null)?((Number(sc.historySignal)-base)/base)*(sc.historyWeight??0.12):0;
  const imp=fmtSignedPct(histDelta);
  return {icon:REASON_SIGNAL_ICONS.base,title:'本季基准 & 历史对阵',weight:`底座 ${baseW}% · 历史 ${hW}%`,impact:`基准 ${base.toFixed(1)}分`,tone:imp.tone==='neutral'?'info':imp.tone,bar:Math.max(35,baseW)};
 }
 if(text.includes('PTS 防守位次')||text.startsWith('对位样本')){
  const imp=fmtSignedPct(Number(sc.matchupFactor??1)-1);
  return {icon:REASON_SIGNAL_ICONS.matchup,title:'五位置防守对位',weight:`权重 ${mW}%`,impact:imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('最近 6 场均分')||text.includes('近期逐场日志')||text.startsWith('本赛季')){
  const recDelta=(base>0&&sc.recentSignal!=null)?((Number(sc.recentSignal)-base)/base)*(sc.recentWeight??0.3):0;
  const imp=fmtSignedPct(recDelta);
  return {icon:REASON_SIGNAL_ICONS.recent,title:'近 6 场近期状态',weight:`权重 ${rW}%`,impact:imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('轮换风险')||text.includes('上场时间')){
  const imp=fmtSignedPct(Number(sc.rotationFactor??1)-1);
  return {icon:REASON_SIGNAL_ICONS.clock,title:'轮换时间门槛 (16m)',weight:'乘子风控',impact:imp.tone==='neutral'?'足额轮换 0%':imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('背靠背')){
  if(sc.isBackToBack&&Number(sc.b2bFactor??1)>=0.999){
   return {icon:REASON_SIGNAL_ICONS.b2b,title:'背靠背体能评估',weight:'主攻豁免',impact:'豁免 -5%',tone:'pos',bar:32};
  }
  const imp=fmtSignedPct(Number(sc.b2bFactor??1)-1);
  return {icon:REASON_SIGNAL_ICONS.b2b,title:'背靠背体能评估',weight:'疲劳系数',impact:sc.isBackToBack?imp.label:'满体能 0%',tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('球权趋势')||text.includes('球权回调')||text.includes('首发组合')){
  if(Number(sc.starReturnFactor??1)<0.999){
   const imp=fmtSignedPct(Number(sc.starReturnFactor)-1);
   return {icon:REASON_SIGNAL_ICONS.takeover,title:'核心回归球权稀释',weight:'On/Off 校准',impact:imp.label,tone:'neg',bar:imp.bar};
  }
  const imp=fmtSignedPct(Number(sc.lineupContextFactor??1)-1);
  const rawTk=Number(sc.extraTakeoverBoost??sc.advancedContext?.lineupTakeoverBoost??0);
  const weightTag=rawTk>0.004?`无核接管 +${Math.round(rawTk*100)}%`:'On/Off 实测';
  return {icon:REASON_SIGNAL_ICONS.takeover,title:'核心缺阵真实接管 (On/Off)',weight:weightTag,impact:imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('盘口让分')){
  const imp=fmtSignedPct(Number(sc.gameScriptFactor??1)-1);
  return {icon:REASON_SIGNAL_ICONS.odds,title:'让分比赛脚本',weight:'垃圾时间/焦灼',impact:imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('盘口总分')||text.includes('总分盘口')){
  const imp=fmtSignedPct(Number(sc.totalFactor??1)-1);
  return {icon:REASON_SIGNAL_ICONS.odds,title:'盘口大小球节奏',weight:'权重 4%',impact:imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('伤病状态')||text.includes('网站报告')||text.includes('官方首发')){
  const injF=Number(sc.injuryFactor??1);
  if(p?.injury?.hardExclude)return {icon:REASON_SIGNAL_ICONS.health,title:'伤病与出战资格',weight:'硬性禁选',impact:'禁选 0%',tone:'neg',bar:100};
  const imp=fmtSignedPct(injF-1);
  return {icon:REASON_SIGNAL_ICONS.health,title:'健康状态 & 首发确认',weight:`出战率 ${Math.round(Number(p?.chance??1)*100)}%`,impact:imp.tone==='neutral'?'全额 100%':imp.label,tone:imp.tone==='neutral'?'pos':imp.tone,bar:imp.tone==='neutral'?24:imp.bar};
 }
 if(text.includes('相近位置分钟')||text.includes('队友缺阵预计释放')){
  const imp=fmtSignedPct(Number(sc.minutesFactor??1)-1);
  const addM=Number(sc.opportunityMinutes??p?.opportunityMinutes??0);
  return {icon:REASON_SIGNAL_ICONS.minutes,title:'同位置伤缺分钟分配',weight:addM>0?`+${addM.toFixed(1)} 分钟`:'重合度 <20%',impact:imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('跨位置')||text.includes('球权防重计')){
  const netU=Number(sc.netUsageBoost??(Number(sc.usageFactor??1)-1));
  const rawU=Number(sc.rawUsageBoost??0);
  if(netU>0.004){
   const imp=fmtSignedPct(netU);
   return {icon:REASON_SIGNAL_ICONS.usage,title:'跨位置核心球权释放',weight:`承接 ${Math.round(Number(sc.usageShare??0)*100)}%`,impact:imp.label,tone:'pos',bar:imp.bar};
  }
  if(rawU>0.004){
   return {icon:REASON_SIGNAL_ICONS.usage,title:'跨位置球权防重计保护',weight:`理论 +${Math.round(rawU*100)}%`,impact:'已由接管覆盖',tone:'info',bar:40};
  }
  return {icon:REASON_SIGNAL_ICONS.usage,title:'跨位置核心球权释放',weight:'核心球权池',impact:'中性 0%',tone:'neutral',bar:6};
 }
 if(text.includes('前五历史选人')||text.includes('前五阵容样本')){
  const imp=fmtSignedPct(Number(sc.popularityFactor??1)-1);
  return {icon:REASON_SIGNAL_ICONS.crowd,title:'日榜前五选人热度',weight:'权重 18%',impact:imp.label,tone:imp.tone,bar:imp.bar};
 }
 if(text.includes('防爆雷修正')||text.includes('性价比修正')){
  const vb=Number(p?.valueBoost??0);
  if(vb<0){
   const imp=fmtSignedPct(vb);
   return {icon:REASON_SIGNAL_ICONS.shield,title:'低薪高波动防爆雷',weight:'仅影响选阵',impact:`选阵 ${imp.label}`,tone:'neg',bar:imp.bar};
  }
  return {icon:REASON_SIGNAL_ICONS.shield,title:'性价比与防爆雷风控',weight:'选阵评估',impact:'无折扣 0%',tone:'neutral',bar:8};
 }
 return {icon:REASON_SIGNAL_ICONS.shield,title:`模型校准说明 #${index+1}`,weight:'规则透明',impact:'基准 ×1.00',tone:'neutral',bar:8};
}

function renderPlayerSignalOverview(p){
 const sc=p?.scoreComponents;
 if(!sc)return '';
 const base=Number(p?.baseScore??0);
 const proj=Number(p?.projected??0);
 const rW=Math.round(Number(sc.recentWeight??0.3)*100);
 const hW=Math.round(Number(sc.historyWeight??0.12)*100);
 const baseW=Math.max(0,100-(sc.recentSignal!=null?rW:0)-(sc.historySignal!=null?hW:0));
 const chips=[
  {name:'本季底座',val:`${baseW}%`,sub:`${base.toFixed(1)}分`,tone:'info'},
  {name:'近6场状态',val:`${rW}%`,sub:sc.recentSignal!=null?`${sc.recentSignal}分`:'无样本',tone:(sc.recentSignal!=null&&base>0)?(sc.recentSignal>=base?'pos':'neg'):'neutral'},
  {name:'历史对阵',val:`${hW}%`,sub:sc.historySignal!=null?`${sc.historySignal}分`:'中性',tone:(sc.historySignal!=null&&base>0)?(sc.historySignal>=base?'pos':'neg'):'neutral'},
  {name:'无核接管',val:fmtSignedPct(Number(sc.lineupContextFactor??1)-1).label,sub:Number(sc.extraTakeoverBoost??0)>0?`实测+${Math.round(sc.extraTakeoverBoost*100)}%`:'常规',tone:fmtSignedPct(Number(sc.lineupContextFactor??1)-1).tone},
  {name:'替补分钟',val:fmtSignedPct(Number(sc.minutesFactor??1)-1).label,sub:`预计${p.projectedMinutes??'—'}m`,tone:fmtSignedPct(Number(sc.minutesFactor??1)-1).tone},
  {name:'跨位球权',val:Number(sc.netUsageBoost??0)>0.004?fmtSignedPct(sc.netUsageBoost).label:(Number(sc.rawUsageBoost??0)>0.004?'已覆盖':'0%'),sub:sc.vacatedStars?.length?`缺${sc.vacatedStars.length}核`:'无缺核',tone:Number(sc.netUsageBoost??0)>0.004?'pos':(Number(sc.rawUsageBoost??0)>0.004?'info':'neutral')},
 ];
 const totalDelta=base>0?proj-base:0;
 const deltaStr=`${totalDelta>=0?'+':''}${totalDelta.toFixed(1)} 分`;
 return `<div class="signal-overview-strip">
  <div class="signal-waterfall">
   <span>本季基准 <b>${base.toFixed(1)}</b></span>
   <i>→</i>
   <span>综合修正 <b class="${totalDelta>=0?'is-pos':'is-neg'}">${deltaStr}</b></span>
   <i>→</i>
   <span>最终预计 <strong class="is-final">${proj.toFixed(1)}</strong></span>
  </div>
  <div class="signal-chip-grid">${chips.map(c=>`<div class="signal-mini-chip is-${c.tone}"><small>${c.name}</small><b>${c.val}</b><span>${escapeHtml(c.sub)}</span></div>`).join('')}</div>
 </div>`;
}

function renderPlayerReasonsSection(p){
 if(!p?.reasons?.length)return '';
 const cards=p.reasons.map((r,i)=>{
  const meta=decoratePlayerReason(r,i,p);
  return `<article class="reason-card is-${meta.tone}">
   <div class="reason-card-top">
    <span class="reason-icon" aria-hidden="true">${meta.icon}</span>
    <div class="reason-title-wrap">
     <b>${escapeHtml(meta.title)}</b>
     <span class="reason-weight-tag">${escapeHtml(meta.weight)}</span>
    </div>
    <span class="reason-impact-pill is-${meta.tone}">${escapeHtml(meta.impact)}</span>
   </div>
   <div class="reason-impact-track" aria-hidden="true"><i style="width:${meta.bar}%"></i></div>
   <p class="reason-card-desc">${escapeHtml(r)}</p>
  </article>`;
 }).join('');
 return `<section class="player-reasons-section">
  <div class="player-recent-head"><div><small>MODEL SIGNAL WEIGHTS &amp; IMPACT</small><b>模型判断依据与权重影响拆解</b></div><span>共 ${p.reasons.length} 项信号</span></div>
  ${renderPlayerSignalOverview(p)}
  <div class="player-reasons-list">${cards}</div>
 </section>`;
}
async function openReason(id,slate=null,fallbackMeta=null){
 const seq=++playerDetailSeq;
 const resolved=findPlayerInState(id,fallbackMeta?.name,slate);
 const p=resolved.player;
 const playerId=String(p?.id??id??'').trim();
 const displayName=p?.name??fallbackMeta?.name??(playerId?`球员 ${playerId}`:'未知球员');
 const teamCode=p?.team??fallbackMeta?.team??'';
 const headshot=p?playerHeadshot(p):(playerId?`/api/player-headshot?ids=${encodeURIComponent(playerId)}`:null);
 const posLabel=p?.position==='front'?'前场':p?.position==='back'?'后场':'';
 const subParts=[p?.englishName,teamCode?team(teamCode):null,posLabel,p?.opponent?`vs ${team(p.opponent)}`:null].filter(Boolean);
 const projected=p?.projected!=null&&Number.isFinite(Number(p.projected))?Number(p.projected):null;

 const headBox=$('reason-head-meta');
 if(headBox){
  headBox.innerHTML=`<div class="player-detail-hero">
   ${headshot?`<img class="player-detail-avatar" src="${escapeHtml(headshot)}" alt="" onerror="this.style.visibility='hidden'">`:`<span class="player-detail-avatar is-fallback">${escapeHtml(displayName.slice(0,1))}</span>`}
   <div class="player-detail-title">
    <p class="eyebrow">PLAYER DETAIL · RECENT FORM</p>
    <h3 id="reason-name">${escapeHtml(displayName)}</h3>
    <div class="player-detail-sub">${escapeHtml(subParts.join(' · ')||'NBA 球员')}${p?.injury?` <span class="player-health-pill is-warn">${escapeHtml(p.injury.label??'伤病关注')}</span>`:''}</div>
   </div>
   ${projected!=null?`<div class="player-detail-badge"><small>${resolved.slate?.dateKey?`${fmtDate(resolved.slate.dateKey)} 预计`:'今日预计'}</small><strong>${projected.toFixed(1)}</strong><span>能量 ${escapeHtml(p.energy??'—')} · 性价比 ${escapeHtml(p.value??'—')}</span></div>`:''}
  </div>`;
 }

 const reasonsHtml=renderPlayerReasonsSection(p);

 const bodyEl=$('reason-body');
 bodyEl.innerHTML=`<div id="player-recent-slot" class="player-recent-loading"><div class="loader"></div><span>正在拉取最近比赛数据与得分走势…</span></div>${reasonsHtml}`;
 const dialog=$('reason-dialog');
 if(!dialog.open)dialog.showModal();

 if(!/^\d+$/.test(playerId)){
  const slot=$('player-recent-slot');
  if(slot)slot.outerHTML='<div class="player-recent-panel"><div class="player-logs-empty">缺少球员数字 ID，暂时无法拉取逐场数据。</div></div>';
  return;
 }

 const cached=playerLogsClientCache.get(playerId);
 if(cached&&Date.now()-cached.at<10*60_000){
  const slot=$('player-recent-slot');
  if(slot&&seq===playerDetailSeq)slot.outerHTML=renderPlayerRecentSection(cached.games,projected,cached.source);
  return;
 }

 try{
  const r=await fetch(`/api/player-logs?id=${encodeURIComponent(playerId)}&limit=10`,{cache:'no-store'});
  const d=await readJsonSafe(r);
  if(!r.ok)throw new Error(d.error??`HTTP ${r.status}`);
  playerLogsClientCache.set(playerId,{at:Date.now(),games:d.games??[],source:d.source??''});
  if(seq!==playerDetailSeq)return;
  const slot=$('player-recent-slot');
  if(slot)slot.outerHTML=renderPlayerRecentSection(d.games??[],projected,d.source??'');
 }catch(err){
  if(seq!==playerDetailSeq)return;
  const slot=$('player-recent-slot');
  if(slot)slot.outerHTML=`<div class="player-recent-panel"><div class="player-logs-empty">近期逐场数据加载失败：${escapeHtml(err.message??'网络异常')}</div></div>`;
 }
}

// 全局事件委托：无论在「推荐阵容 / 已提交阵容 / 指定球员 / 逐日回测」哪里点击球员，均可直接查看近期走势与逐场统计
$('lineup-list')?.addEventListener('click',event=>{
 const card=event.target.closest('.player-card[data-player]');
 if(!card)return;
 const slate=state?.slates.find(s=>s.dateKey===selectedDate)??state?.slates?.[0];
 openReason(card.dataset.player,slate);
});
for(const containerId of ['must-have-chips','not-include-chips']){
 $(containerId)?.addEventListener('click',event=>{
  if(event.target.closest('button[data-remove]'))return;
  const card=event.target.closest('.player-card[data-player]');
  if(!card)return;
  const slate=state?.slates.find(s=>s.dateKey===selectedDate)??state?.slates?.[0];
  openReason(card.dataset.player,slate);
 });
}
$('history-list')?.addEventListener('click',event=>{
 const el=event.target.closest('.is-clickable-player');
 if(!el)return;
 const pid=el.dataset.playerId,pname=el.dataset.playerName,pteam=el.dataset.playerTeam;
 if(!pid&&!pname)return;
 openReason(pid||null,null,{name:pname,team:pteam});
});
const handleForecastFilter=event=>{
 const panel=event.target.closest('.forecast-filter-panel[data-ft-key]');
 if(!panel)return;
 const raw=window.__forecastTableStore?.get(panel.dataset.ftKey);
 if(!Array.isArray(raw))return;
 const q=panel.querySelector('.forecast-filter-name')?.value.trim().toLowerCase()??'';
 const tm=panel.querySelector('.forecast-filter-team')?.value??'';
 const sortMode=panel.querySelector('.forecast-filter-sort')?.value??'pred-desc';
 const onlyGames=panel.querySelector('.forecast-filter-hasgame')?.checked!==false;
 const filtered=raw.filter(p=>{
  if(onlyGames&&!p.hasGame)return false;
  if(tm&&p.team!==tm)return false;
  if(q&&!`${p.name??''} ${team(p.team??'')} ${team(p.opponent??'')}`.toLowerCase().includes(q))return false;
  return true;
 });
 filtered.sort((a,b)=>{
  if(sortMode==='act-desc')return Number(b.actual??-999)-Number(a.actual??-999);
  if(sortMode==='delta-desc')return Number(b.delta??-999)-Number(a.delta??-999);
  if(sortMode==='delta-asc')return Number(a.delta??999)-Number(b.delta??999);
  return Number(b.predicted??0)-Number(a.predicted??0);
 });
 const tbody=panel.querySelector('tbody');
 if(tbody){
  tbody.innerHTML=filtered.map(player=>`<tr class="is-clickable-player" data-player-id="${escapeHtml(player.id)}" data-player-name="${escapeHtml(player.name)}" data-player-team="${escapeHtml(player.team??'')}"><td><b>${escapeHtml(player.name)}</b> <small>${escapeHtml(team(player.team??''))}</small></td><td>${player.hasGame?escapeHtml(team(player.opponent??'未知')):'无赛'}</td><td>${Number(player.predicted).toFixed(1)}</td><td>${player.actual==null?'待结算':Number(player.actual).toFixed(1)}</td><td class="${player.delta==null?'':player.delta>0?'is-under':player.delta<0?'is-over':''}">${player.delta==null?'—':`${player.delta>0?'+':''}${Number(player.delta).toFixed(1)}`}</td></tr>`).join('')||'<tr><td colspan="5" class="empty-state">当前筛选条件下暂无球员</td></tr>';
 }
 const cnt=panel.querySelector('.forecast-filter-count b');
 if(cnt)cnt.textContent=String(filtered.length);
};
$('history-list')?.addEventListener('input',handleForecastFilter);
$('history-list')?.addEventListener('change',handleForecastFilter);
$('reason-dialog')?.addEventListener('click',event=>{
 if(event.target===$('reason-dialog'))$('reason-dialog').close();
});
$('must-have-search').oninput=()=>showPlayerSuggestions('mustHave','must-have-search','must-have-results');$('not-include-search').oninput=()=>showPlayerSuggestions('notInclude','not-include-search','not-include-results');
 function showPlayerSuggestions(key,inputId,resultId){const input=$(inputId),box=$(resultId),slate=state?.slates.find(s=>s.dateKey===selectedDate),needle=input.value.trim().toLowerCase();if(!slate||needle.length<1){box.classList.add('hidden');return;}const candidates=(slate.players??[]).filter(p=>!playerConstraints[key].includes(String(p.id))&&(`${p.name??''} ${p.englishName??''} ${p.team??''}`.toLowerCase().includes(needle))).slice(0,8);box.innerHTML=candidates.map(p=>`<button type="button" class="suggestion-player" data-id="${p.id}">${constraintPlayerRow(p,key,false)}</button>`).join('')||'<button type="button" disabled>没有匹配球员</button>';box.classList.remove('hidden');box.querySelectorAll('[data-id]').forEach(button=>button.onclick=()=>{if(key==='mustHave'&&playerConstraints[key].length>=4){toast('必须包含的球员最多选择 4 人');return;}playerConstraints[key].push(String(button.dataset.id));constraintsApplied=false;input.value='';box.classList.add('hidden');renderConstraintOptions(slate);markModelPending(true);});}
for(const [inputId,resultId] of [['must-have-search','must-have-results'],['not-include-search','not-include-results']]){$(inputId).onfocus=()=>$(inputId).dispatchEvent(new Event('input'));document.addEventListener('click',event=>{if(!event.target.closest(`#${inputId}`)&&!event.target.closest(`#${resultId}`))$(resultId).classList.add('hidden');});}
function closeSubmitDialog(){const dialog=$('submit-confirm-dialog');if(dialog.open)dialog.close();resetSubmitDialog();}
function resetSubmitDialog(){submitDialogMode='single';$('submit-token').value='';$('submit-token-error').textContent='';$('submit-token-label').hidden=false;$('submit-token').hidden=false;$('cancel-submit-lineup-bottom').hidden=false;$('confirm-submit-lineup').disabled=false;$('confirm-submit-lineup').textContent='确认并提交';$('confirm-submit-lineup').onclick=submitFromDialog;}
let submitDialogMode='single';
function openSubmitDialog(mode,title,summary){submitDialogMode=mode;$('submit-confirm-title').textContent=title;$('submit-confirm-summary').textContent=summary;$('submit-token').value='';$('submit-token-error').textContent='';$('submit-token-label').hidden=false;$('submit-token').hidden=false;$('cancel-submit-lineup-bottom').hidden=false;$('confirm-submit-lineup').disabled=false;$('confirm-submit-lineup').textContent='确认并提交';$('confirm-submit-lineup').onclick=submitFromDialog;$('submit-confirm-dialog').showModal();$('submit-token').focus();}
$('close-dialog').onclick=()=>$('reason-dialog').close();$('refresh').onclick=()=>load(true);$('recalculate').onclick=async()=>{
  const actionId=++manualActionSeq;
  cancelBackgroundRefresh();
  const btn=$('recalculate');
  if(btn)btn.disabled=true;
  const targetBefore=selectedDate;
  startProgressBanner({title:'正在重新计算阵容',detail:'正在拉取最新赛程、伤病与赔率并重算最优五人阵容'});
  try{
    const r=await fetch('/api/recalculate',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({dateKey:selectedDate})});
    const d=await readJsonSafe(r);
    if(!r.ok)throw new Error(d.error);
    if(actionId!==manualActionSeq)return;
    state=d;
    syncSelectedDate(d,d.activeDateKey??targetBefore);
    if(selectedDate)lineupStatusByDate.delete(selectedDate);
    render();
    $('live-state').textContent='数据已同步';
    $('live-detail').textContent=`${d.live.players} 名球员 · ${d.live.games} 场赛程`;
    const switchedMsg=d.switchedFromDateKey?`${fmtDate(d.switchedFromDateKey)} 已过 DDL，已自动切换并重算 ${fmtDate(selectedDate)} 阵容`:`已用最新数据重新计算 ${fmtDate(selectedDate)} 阵容并记录版本`;
    completeProgressBanner('重新计算完成',switchedMsg);
    toast(switchedMsg);
  }catch(e){
    if(actionId!==manualActionSeq)return;
    hideProgressBannerImmediate();
    toast(e.message);
  }finally{
    if(btn)btn.disabled=false;
  }
};
$('lineup-tab-recommended').onclick=()=>{lineupView='recommended';const slate=state?.slates.find(item=>item.dateKey===selectedDate);if(slate)renderLineupView(slate);};$('lineup-tab-submitted').onclick=()=>{lineupView='submitted';const slate=state?.slates.find(item=>item.dateKey===selectedDate);if(slate)renderLineupView(slate);};$('retry-lineup-status').onclick=()=>refreshLineupStatus(selectedDate,{force:true});$('refresh').addEventListener('click',()=>lineupStatusByDate.delete(selectedDate),{capture:true});$('submit-lineup').onclick=()=>{const slate=state?.slates.find(s=>s.dateKey===selectedDate);if(!slate?.lineup||slate.recommendationUnavailable)return toast('当前没有可提交的推荐阵容');const cmp=computeLineupComparison(slate,lineupStatusByDate.get(selectedDate));let warn='';if(cmp?.action==='keep')warn=`\n\n⚠ 提醒：账号当前已提交阵容按最新数据预计 ${cmp.submittedExpected} 分 ≥ 今日推荐 ${cmp.modelExpected} 分${cmp.priceLockedBonus?`（且享 +${cmp.overCap} 能量锁价红利）`:''}，模型建议不要动。如仍要覆盖，请在下方输入口令确认。`;else if(cmp?.action==='defer-price-lock')warn=`\n\n⚠ 提醒：账号已提交阵容当前享 +${cmp.overCap} 能量锁价红利（实时 ${cmp.submittedEnergy}/150），一旦覆盖将无法改回超额阵容；自动流程会在 DDL 前 1 小时做最终比对。`;const summary=`将 ${selectedDate} 的阵容提交到你的“每日一阵”账号：${slate.lineup.players.map(p=>p.name).join('、')}。预计 ${slate.lineup.expected} 分，能量 ${slate.lineup.energy}/${slate.lineup.energyCap??150}。${warn}`;openSubmitDialog('single','确认同步到每日一阵',summary);};
$('sync-week').onclick=()=>{const slates=(state?.slates??[]).filter(s=>s.lineup&&!s.recommendationUnavailable).slice(0,7);if(!slates.length)return toast('当前没有可同步的阵容');const preview=slates.map(s=>`${s.dateKey}：${s.lineup.players.map(p=>p.name).join('、')}（预期 ${s.lineup.expected} 分，能量 ${s.lineup.energy}/${s.lineup.energyCap??150}）`).join('\n');openSubmitDialog('week',`确认同步未来 ${slates.length} 天`,`将逐日同步以下阵容：\n${preview}\n\n保护机制：已锁定日期会自动跳过；账号中已提交且最新预计分更高（或享周一调价锁价红利）的日期会自动保留不覆盖，并在每天 DDL 前 1 小时由自动流程做最终比对。`);};
async function submitFromDialog(){const token=$('submit-token').value.trim();if(!token){$('submit-token-error').textContent='请输入网页提交口令后再继续。';$('submit-token').focus();return;}const mode=submitDialogMode,button=mode==='week'?$('sync-week'):$('submit-lineup'),confirmButton=$('confirm-submit-lineup');const slate=mode==='single'?state?.slates.find(s=>s.dateKey===selectedDate):null;if(mode==='single'&&(!slate?.lineup||slate.recommendationUnavailable)){closeSubmitDialog();return toast('当前没有可提交的阵容');}button.disabled=true;confirmButton.disabled=true;confirmButton.textContent='正在提交…';try{const endpoint=mode==='week'?'/api/submit-week':'/api/submit';const options={method:'POST',headers:{...(mode==='single'?{'Content-Type':'application/json'}:{}),'x-bao5-submit-token':token},...(mode==='single'?{body:JSON.stringify({dateKey:selectedDate,playerIds:slate.lineup.players.map(p=>p.id),force:true})}:{body:'{}'})};const response=await fetch(endpoint,options);const result=await response.json();if(!response.ok)throw new Error(result.error??result.summary??'提交失败');if(mode==='single'){closeSubmitDialog();toast(result.message);await refreshLineupStatus(selectedDate,{force:true});return;}const details=(result.results??[]).map(x=>`${x.dateKey}：${x.status==='submitted'?'已提交':x.status==='kept'?'已保留':x.status==='unchanged'?'已一致':x.status==='skipped'?'已跳过':'失败'}${x.message?`（${x.message}）`:''}`).join('\n');$('submit-confirm-title').textContent='未来日期同步结果';$('submit-confirm-summary').textContent=`${result.summary??'同步处理完成'}\n\n${details}`;$('submit-token-label').hidden=true;$('submit-token').hidden=true;$('cancel-submit-lineup-bottom').hidden=true;confirmButton.disabled=false;confirmButton.textContent='关闭结果';confirmButton.onclick=closeSubmitDialog;submitDialogMode='result';lineupStatusByDate.delete(selectedDate);await load(true);}catch(error){$('submit-token-error').textContent=error.message;}finally{button.disabled=false;if(mode==='single')renderLineupSyncStatus(state?.slates.find(item=>item.dateKey===selectedDate));if(submitDialogMode!=='result'){confirmButton.disabled=false;confirmButton.textContent='确认并提交';}}}
$('cancel-submit-lineup').onclick=closeSubmitDialog;$('cancel-submit-lineup-bottom').onclick=closeSubmitDialog;$('submit-confirm-dialog').addEventListener('close',resetSubmitDialog);for(const id of ['filter-name','filter-team','filter-opponent'])$(id).addEventListener(id==='filter-name'?'input':'change',()=>{window.candidatePage=0;const slate=state?.slates.find(s=>s.dateKey===selectedDate);if(slate)renderTable(slate);});$('candidate-sort').onchange=()=>setSortPending(true);$('candidate-sort-apply').onclick=()=>{setSortPending(false);window.candidatePage=0;const slate=state?.slates.find(s=>s.dateKey===selectedDate);if(!slate)return;renderTable(slate);const label=$('candidate-sort').selectedOptions?.[0]?.text??'所选方式';toast('候选球员池已按「'+label+'」重新排序');};$('candidate-prev').onclick=()=>{window.candidatePage=Math.max(0,(window.candidatePage??0)-1);const slate=state?.slates.find(s=>s.dateKey===selectedDate);if(slate)renderTable(slate);};$('candidate-next').onclick=()=>{window.candidatePage=(window.candidatePage??0)+1;const slate=state?.slates.find(s=>s.dateKey===selectedDate);if(slate)renderTable(slate);};$('model-mode').onchange=()=>{const mode=$('model-mode').value;if(mode==='custom'){for(const key of ['recent','history','matchup','odds','crowd']){const value=Math.round(Number((state?.weights??{})[key]??0)*100);$(`weight-${key}`).value=value;$(`weight-${key}-number`).value=value;$(`weight-${key}-value`).textContent=`${value}%`;}updateWeightTotal();markModelPending(true);}else saveModelMode();};$('rank-metric')?.addEventListener('change',e=>{rankMetric=e.target.value;renderMyRank();});$('apply-model').onclick=()=>saveModelMode();for(const key of ['recent','history','matchup','odds','crowd']){$(`weight-${key}`).oninput=e=>setWeightValue(key,e.target.value);$(`weight-${key}-number`).oninput=e=>{if(e.target.value==='')return;setWeightValue(key,e.target.value);};$(`weight-${key}-number`).onchange=e=>{if(e.target.value==='')setWeightValue(key,0);};}function markModelPending(on){$('apply-model').classList.toggle('is-pending',on);$('model-pending').classList.toggle('hidden',!on);}function setSortPending(on){$('candidate-sort-apply').disabled=!on;$('candidate-sort').classList.toggle('is-pending',on);$('sort-pending').classList.toggle('hidden',!on);}async function saveModelMode(){markModelPending(false);const apply=$('apply-model'),label=apply.innerHTML;apply.disabled=true;apply.textContent='正在重算…';try{const mode=$('model-mode').value;const customWeights=Object.fromEntries(['recent','history','matchup','odds','crowd'].map(k=>[k,Number($(`weight-${k}`).value)/100]));if(mode==='custom'&&Object.values(customWeights).reduce((a,b)=>a+b,0)>1){toast('五项比例合计不能超过 100%');markModelPending(true);return;}const r=await fetch('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode,customWeights:mode==='custom'?customWeights:null})});if(!r.ok)return toast('模式保存失败');await load(true);const slate=state?.slates.find(s=>s.dateKey===selectedDate);if(slate&&(playerConstraints.mustHave.length||playerConstraints.notInclude.length)){$('constraint-message').textContent='模式重算不会改变当前约束阵容，请点击“应用约束并选人”更新';}toast('决策设置已保存，模型阵容已重新计算');}finally{apply.disabled=false;apply.innerHTML=label;}}async function applyModelAndConstraints(){
 const apply=$('apply-model'),label=apply.innerHTML,mode=$('model-mode').value,keys=['recent','history','matchup','odds','crowd'];
 const customWeights=Object.fromEntries(keys.map(k=>[k,Number($(`weight-${k}`).value)/100]));
 const budget=Number($('lineup-budget').value);
 if(!Number.isInteger(budget)||budget<1||budget>150){toast('预算上限必须是 1 到 150 之间的整数');return;}
 if(mode==='custom'&&Object.values(customWeights).reduce((a,b)=>a+b,0)>1){toast('五项比例合计不能超过 100%');return;}
 if(playerConstraints.mustHave.some(id=>playerConstraints.notInclude.includes(id))){toast('同一球员不能同时包含和排除');return;}
 apply.disabled=true;apply.textContent='正在重算…';markModelPending(false);
 try{const response=await fetch('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode,customWeights:mode==='custom'?customWeights:null})});const result=await response.json();if(!response.ok)throw new Error(result.error??'决策设置保存失败');await load(true);const slate=state?.slates.find(s=>s.dateKey===selectedDate);constraintsApplied=false;if(slate&&(playerConstraints.mustHave.length||playerConstraints.notInclude.length||budget<150)){if(!applyPlayerConstraints(slate))throw new Error($('constraint-message').textContent);constraintsApplied=true;}else $('constraint-message').textContent='未指定球员或自定义预算时，直接使用模型推荐阵容';toast('决策模式、球员约束与预算已应用，阵容已重算');}catch(error){toast(error.message);}finally{apply.disabled=false;apply.innerHTML=label;}
}
$('apply-model').onclick=applyModelAndConstraints;
$('lineup-budget').oninput=()=>{constraintsApplied=false;markModelPending(true);$('constraint-message').textContent='预算已调整，点击“应用并重算阵容”生效';};
document.addEventListener('click',event=>{
 const dockTab=event.target.closest?.('.slate-dock-tab[data-slate-tab]');
 if(dockTab){
  const dock=dockTab.closest('.slate-dock');
  const tabKey=dockTab.dataset.slateTab;
  if(dock&&tabKey){
   dock.dataset.activeTab=tabKey;
   dock.querySelectorAll('.slate-dock-tab').forEach(btn=>{
    const on=btn.dataset.slateTab===tabKey;
    btn.classList.toggle('is-active',on);
    btn.setAttribute('aria-selected',String(on));
   });
   dock.querySelectorAll('.slate-dock-panel').forEach(panel=>{
    const on=panel.dataset.slatePanel===tabKey;
    panel.classList.toggle('is-active',on);
    panel.hidden=!on;
   });
  }
  return;
 }
 const ctrlBtn=event.target.closest?.('.games-ctrl-btn[data-games-action]');
 if(ctrlBtn){
  const action=ctrlBtn.dataset.gamesAction;
  if(action==='toggle-pause')gamesMarqueePaused=!gamesMarqueePaused;
  if(action==='toggle-expand')gamesViewExpanded=!gamesViewExpanded;
  const slate=state?.slates?.find(s=>s.dateKey===selectedDate);
  if(slate)$('games-list').innerHTML=renderGamesCarousel(slate.games);
  return;
 }
 const gameCard=event.target.closest?.('.game-row.is-logo-card[data-game-key]');
 if(gameCard){
  const away=gameCard.dataset.away,home=gameCard.dataset.home,key=gameCard.dataset.gameKey;
  const teamSelect=$('filter-team');
  if(teamSelect&&(away||home)){
   const nextTeam=activeGameFilterKey===key?(teamSelect.value===away?home:''):away;
   activeGameFilterKey=nextTeam?key:'';
   teamSelect.value=nextTeam;
   teamSelect.dispatchEvent(new Event('change',{bubbles:true}));
   const slate=state?.slates?.find(s=>s.dateKey===selectedDate);
   if(slate)$('games-list').innerHTML=renderGamesCarousel(slate.games);
   toast(nextTeam?`候选池已筛选「${team(nextTeam)}」（再点切换对手或重置）`:'已重置候选池球队筛选');
  }
 }
});
$('model-mode').onchange=()=>{const mode=$('model-mode').value;if(mode==='custom'){for(const key of ['recent','history','matchup','odds','crowd']){const value=Math.round(Number((state?.weights??{})[key]??0)*100);$(`weight-${key}`).value=value;$(`weight-${key}-number`).value=value;$(`weight-${key}-value`).textContent=`${value}%`;}updateWeightTotal();}markModelPending(true);};load();setInterval(updateDdlCountdown,1000);setInterval(()=>{if(!document.hidden)load(true);},30*60*1000);
