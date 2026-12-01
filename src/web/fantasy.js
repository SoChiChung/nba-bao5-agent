import { createProjector } from './fantasy-projection.js';

const $ = id => document.getElementById(id);
const LOCKS_KEY = 'nba-fantasy-planner-locked-v1';
const WANT_KEY = 'nba-fantasy-planner-want-v1';
const AVOID_KEY = 'nba-fantasy-planner-avoid-v1';
const ACCOUNT_KEY = 'nba-fantasy-planner-account-v1';
const MAX_PICKS = 3;
const MAX_WINDOW_DAYS = 60;
const DEFAULT_WINDOW_DAYS = 30;
let data = null;
let uiProjector = null;
let lockedIds = readLocks();
let wantIds = readIds(WANT_KEY);
let avoidIds = readIds(AVOID_KEY);
let accountTeam = null;
let loading = null;
let selectedPlanIndex = 0;
let nextDeadlineTimer = null;

function readIds(key) { try { const value = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(value) ? value.map(String) : []; } catch { return []; } }
function readLocks() { return readIds(LOCKS_KEY); }
function escapeHtml(value) { return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]); }
function team(id) { return data?.teams.find(item => String(item.id) === String(id)); }
function teamLabel(id) { const item = team(id); return item ? `${item.shortName} ${item.name}` : `球队 ${id}`; }
function playerLabel(player) { return player?.fullName || player?.name || `球员 ${player?.id ?? ''}`; }
function price(cost) { return `$${(Number(cost ?? 0) / 10).toFixed(1)}`; }
function shortDate(date) { return date ? new Date(date).toLocaleDateString('zh-CN', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric' }) : '日期待定'; }
function bjtTime(date) {
  if (!date) return '待定';
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? '待定' : d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}
function eventLabel(event) { return String(event?.name ?? '').replace('Gameweek ', 'GW').replace(' - Day ', '.'); }

function windowCandidates() {
  const startId = Number($('fantasy-start-event').value);
  return (data?.events ?? [])
    .filter(event => !Number.isFinite(startId) || Number(event.id) >= startId)
    .slice(0, MAX_WINDOW_DAYS);
}

function currentWindow() {
  const list = windowCandidates();
  const endId = Number($('fantasy-end-event').value);
  return Number.isFinite(endId) ? list.filter(event => Number(event.id) <= endId) : list;
}

function renderStartOptions() {
  const select = $('fantasy-start-event');
  const previous = select.value;
  select.innerHTML = (data?.events ?? []).map(event => `<option value="${escapeHtml(event.id)}">${escapeHtml(eventLabel(event))} · 北京时间 ${escapeHtml(bjtTime(event.deadline))} 截止</option>`).join('');
  if (previous && [...select.options].some(option => option.value === previous)) select.value = previous;
  syncEndOptions();
}

function syncEndOptions() {
  const select = $('fantasy-end-event');
  if (!select) return;
  const previous = select.value;
  const list = windowCandidates();
  select.innerHTML = list.map((event, index) => `<option value="${escapeHtml(event.id)}">${escapeHtml(eventLabel(event))} · ${index + 1} 个比赛日</option>`).join('');
  const keepPrevious = previous && [...select.options].some(option => option.value === previous);
  const fallback = String(list[Math.min(DEFAULT_WINDOW_DAYS, list.length) - 1]?.id ?? '');
  select.value = keepPrevious ? previous : fallback;
  renderWildcardEventOptions();
}

function renderWildcardEventOptions() {
  const select = $('fantasy-wildcard-event');
  if (!select) return;
  const previous = select.value;
  const list = currentWindow();
  select.innerHTML = '<option value="">自动挑选最划算的一天</option>' + list.map(event => `<option value="${escapeHtml(event.id)}">${escapeHtml(eventLabel(event))} · ${escapeHtml(shortDate(event.deadline))} 截止</option>`).join('');
  if (previous && [...select.options].some(option => option.value === previous)) select.value = previous;
}

function syncWildcardField() {
  const enabled = $('fantasy-wildcard-use').checked;
  $('fantasy-wildcard-event-field').classList.toggle('hidden', !enabled);
  if (enabled) renderWildcardEventOptions();
}

function syncFtNote() {
  const perWeek = data?.rules?.freeTransfersPerWeek ?? 2;
  const note = $('fantasy-ft-note');
  if (!note) return;
  const raw = Number($('fantasy-first-ft')?.value);
  const left = Number.isFinite(raw) ? Math.max(0, Math.min(perWeek, Math.round(raw))) : 0;
  note.textContent = `免费转会：本周还剩 ${left} 个${accountTeam ? '（账号读数，可手动改成实际值）' : ''} · 之后每个 Gameweek 重新给 ${perWeek} 个（不结转；满 2 个时自动搜索「一降一升」打包组合）`;
}

function avatarMarkup(player) {
  const initials = playerLabel(player).split(/\s+/).slice(0, 2).map(part => part[0] ?? '').join('').toUpperCase();
  const url = player?.photoUrl ?? (player?.code ? `/api/player-headshot?ids=${encodeURIComponent(player.code)}` : null);
  const image = url ? `<img src="${escapeHtml(url)}" alt="" loading="lazy" onerror="this.parentElement.classList.add('is-fallback');this.remove()">` : '';
  return `<span class="fantasy-avatar ${image ? '' : 'is-fallback'}">${image}<i>${escapeHtml(initials || 'NBA')}</i></span>`;
}

function updateNextActionCountdown() {
  const el = $('fantasy-next-countdown');
  if (!el) return;
  const deadlineMs = Date.parse(el.dataset.deadline ?? '');
  if (!Number.isFinite(deadlineMs)) { el.textContent = ''; return; }
  const diff = deadlineMs - Date.now();
  if (diff <= 0) {
    el.textContent = '本轮已截止';
    el.classList.add('is-urgent');
    return;
  }
  const totalSec = Math.floor(diff / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  el.textContent = `距截止 ${d ? `${d}天 ` : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  el.classList.toggle('is-urgent', diff <= 2 * 3600_000);
}

/** 打开球员预测分拆解弹窗 */
function openPlayerExplain(playerId, eventId = null) {
  if (!data) return;
  const player = data.players.find(p => String(p.id) === String(playerId));
  if (!player) return;
  uiProjector ??= createProjector(data);
  const event = eventId != null ? data.events.find(e => Number(e.id) === Number(eventId)) ?? null : null;
  const exp = uiProjector.explain(player, event);
  const dialog = $('fantasy-explain-dialog');
  if (!dialog) return;

  const teamInfo = team(player.team);
  const oppInfo = exp.opponentId ? team(exp.opponentId) : null;
  const posName = data.rules?.positionRules?.[String(player.position)]?.name ?? '球员';
  $('fantasy-explain-name').textContent = `${playerLabel(player)} · ${teamInfo?.shortName ?? ''}${exp.primaryPos ? ` (${exp.primaryPos})` : ''}`;

  const weights = data.scoring ?? { pts: 1, reb: 1, ast: 2, blk: 3, stl: 3 };
  const statHtml = exp.perStat
    ? `<div class="fantasy-explain-stats">${[
      ['得分', exp.perStat.pts, weights.pts],
      ['篮板', exp.perStat.reb, weights.reb],
      ['助攻', exp.perStat.ast, weights.ast],
      ['盖帽', exp.perStat.blk, weights.blk],
      ['抢断', exp.perStat.stl, weights.stl],
    ].map(([label, val, w]) => `<div><small>${label} (×${w})</small><b>${val}</b></div>`).join('')}</div>`
    : '';

  const lines = [
    event
      ? `目标比赛日：<b>${escapeHtml(eventLabel(event))}</b>（${oppInfo ? `对阵 <b>${escapeHtml(oppInfo.shortName)}</b>` : '当日无比赛'}）· 身价 <b>${price(player.cost)}</b> · ${escapeHtml(posName)}`
      : `长线单场健康态基准 · 身价 <b>${price(player.cost)}</b> · ${escapeHtml(posName)} · 持有率 ${Number(player.selectedBy ?? 0).toFixed(1)}%`,
    `基准产出：场均 <b>${exp.minutes}</b> 分钟 · 收缩后基础分 <b>${exp.base}</b> 分（来源：${exp.source === 'official-aggregate' ? '本季官方统计' : exp.source === 'official-partial' ? '小样本向位置先验收缩' : '同位置先验'}）`,
    exp.recent != null
      ? `近期状态：近 5 场指数衰减分 <b>${exp.recent}</b> 分（混合权重 ${Math.round((exp.recentWeight ?? 0) * 100)}%）`
      : '近期状态：暂无逐场日志，使用赛季均值评估',
    `伤病与出勤时间轴：可用系数 <b>${Math.round(exp.availability * 100)}%</b>（${escapeHtml(exp.availabilityNote)}）`,
    event && oppInfo
      ? `5 位置精细对位：对阵 ${escapeHtml(oppInfo.shortName)} 综合乘数 <b>×${exp.matchup}</b>${exp.matchupDetail?.history ? `（含历史对阵修正 ${exp.matchupDetail.history >= 0 ? '+' : ''}${Math.round(exp.matchupDetail.history * 10)}%）` : ''}`
      : '对位修正：未指定具体比赛日或当日无赛，按中性 ×1.000 展示',
    event
      ? `赛程体能：${exp.backToBack < 1 ? '<b>背靠背作战（×0.95 折损）</b>' : '非背靠背，正常休息（×1.00）'}`
      : null,
    `无偏期望校准：位置分层校准系数 <b>×${exp.calibration}</b>（未校准原始分 ${exp.rawPoints} → 最终预估 <b>${exp.points} 分</b>）`,
  ].filter(Boolean);

  $('fantasy-explain-body').innerHTML = `${statHtml}${lines.map((line, i) => `<div class="reason-line"><b>0${i + 1}</b>　<span>${line}</span></div>`).join('')}`;
  dialog.showModal();
}

export function initFantasy() {
  document.querySelectorAll('.app-tab').forEach(button => button.addEventListener('click', () => switchView(button.dataset.view)));
  $('fantasy-player-search').addEventListener('input', renderSearch);
  $('fantasy-pick-search').addEventListener('input', renderPickResults);
  $('fantasy-generate').addEventListener('click', generate);
  $('fantasy-refresh').addEventListener('click', () => loadData(true));
  $('fantasy-account-load').addEventListener('click', loadAccount);
  $('fantasy-start-event').addEventListener('change', syncEndOptions);
  $('fantasy-end-event').addEventListener('change', renderWildcardEventOptions);
  $('fantasy-wildcard-use').addEventListener('change', syncWildcardField);
  $('fantasy-first-ft').addEventListener('input', syncFtNote);
  $('close-fantasy-explain')?.addEventListener('click', () => $('fantasy-explain-dialog')?.close());
  $('fantasy-explain-dialog')?.addEventListener('click', e => {
    if (e.target === $('fantasy-explain-dialog')) $('fantasy-explain-dialog').close();
  });
  $('fantasy-results')?.addEventListener('click', e => {
    const target = e.target.closest('[data-explain-player]');
    if (!target) return;
    openPlayerExplain(target.dataset.explainPlayer, target.dataset.explainEvent || null);
  });
  $('fantasy-account-id').value = localStorage.getItem(ACCOUNT_KEY) ?? '';
  $('fantasy-account-id').addEventListener('input', () => {
    accountTeam = null;
    $('fantasy-account-summary').textContent = '绑定后会使用账号球员、官方售价和剩余资金规划。';
    $('fantasy-account-summary').classList.remove('is-loaded');
    $('fantasy-budget').disabled = false;
    if (data) $('fantasy-budget').value = (data.rules.budget / 10).toFixed(1);
    $('fantasy-first-ft').value = '2';
    syncFtNote();
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('#fantasy-player-search') && !event.target.closest('#fantasy-player-results')) $('fantasy-player-results').classList.add('hidden');
    if (!event.target.closest('#fantasy-pick-search') && !event.target.closest('#fantasy-pick-results')) $('fantasy-pick-results').classList.add('hidden');
  });
  if (!nextDeadlineTimer) nextDeadlineTimer = setInterval(updateNextActionCountdown, 1000);
  renderLocks();
  renderPicks();
  syncWildcardField();
}

function switchView(id) {
  document.querySelectorAll('.app-tab').forEach(button => button.classList.toggle('active', button.dataset.view === id));
  document.querySelectorAll('.app-view').forEach(view => { view.hidden = view.id !== id; });
  document.querySelector('.topbar')?.classList.toggle('fantasy-active', id === 'fantasy-panel');
  if (id === 'fantasy-panel' && !data) loadData();
}

async function loadData(refresh = false) {
  if (loading) return loading;
  $('fantasy-status').textContent = refresh ? '正在刷新官方数据' : '正在读取官方球员和赛程';
  $('fantasy-generate').disabled = true;
  loading = (async () => {
    try {
      const response = await fetch(`/api/nba-fantasy${refresh ? '?refresh=1' : ''}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? '读取 NBA Fantasy 数据失败');
      data = payload;
      uiProjector = createProjector(data);
      if (!$('fantasy-budget').dataset.initialized) {
        $('fantasy-budget').value = (data.rules.budget / 10).toFixed(1);
        $('fantasy-budget').dataset.initialized = '1';
      }
      $('fantasy-budget').max = (data.rules.budget / 10).toFixed(1);
      $('fantasy-status').textContent = `${data.players.length} 名球员 · ${data.events.length} 个未来比赛日`;
      $('fantasy-updated').textContent = `赛程更新：${new Date(data.updatedAt).toLocaleString('zh-CN', { hour12: false })} · 当前 Gameweek ${data.events[0]?.gameweek ?? '—'}`;
      $('fantasy-rules-note').textContent = `官方规则：${data.rules.squadSize} 人阵容、每队最多 ${data.rules.teamLimit} 人、前后场各 ${data.rules.squadByPosition['1']} 人、每天首发 5 人。计分：得分×${data.scoring?.pts ?? 1}、篮板×${data.scoring?.reb ?? 1}、助攻×${data.scoring?.ast ?? 2}、抢断/盖帽×${data.scoring?.blk ?? 3}（不计失误）。`;
      $('fantasy-generate').disabled = false;
      renderLocks();
      renderPicks();
      renderStartOptions();
      syncFtNote();
      if ($('fantasy-account-id').value.trim() && (!accountTeam || refresh)) await loadAccount(false);
      if (refresh) generate();
    } catch (error) {
      $('fantasy-status').textContent = '赛程读取失败';
      $('fantasy-updated').textContent = error.message;
      $('fantasy-results').innerHTML = `<div class="fantasy-empty fantasy-start"><b>暂时无法载入 NBA Fantasy 数据</b><span>${escapeHtml(error.message)}</span></div>`;
    } finally { loading = null; $('fantasy-generate').disabled = !data; }
  })();
  return loading;
}

function renderSearch() {
  const box = $('fantasy-player-results');
  const query = $('fantasy-player-search').value.trim().toLocaleLowerCase();
  if (!data || query.length < 1) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const items = data.players.filter(player => !lockedIds.includes(String(player.id)) && `${player.fullName} ${player.name} ${teamLabel(player.team)}`.toLocaleLowerCase().includes(query)).slice(0, 10);
  box.innerHTML = items.map(player => `<button type="button" class="fantasy-search-row" data-id="${escapeHtml(player.id)}"><span><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(teamLabel(player.team))} · ${data.rules.positionRules[String(player.position)]?.name ?? '—'} · 场均 ${Number(player.ppg ?? 0).toFixed(1)}</small></span><strong>${price(player.cost)}</strong></button>`).join('') || '<div class="fantasy-search-empty">没有匹配球员</div>';
  box.classList.remove('hidden');
  box.querySelectorAll('[data-id]').forEach(button => button.addEventListener('click', () => {
    if (lockedIds.length >= data.rules.squadSize) return setStatus('锁定人数不能超过完整阵容人数。');
    const id = button.dataset.id;
    lockedIds.push(id);
    localStorage.setItem(LOCKS_KEY, JSON.stringify(lockedIds));
    if (avoidIds.includes(id)) {
      avoidIds = avoidIds.filter(item => item !== id);
      localStorage.setItem(AVOID_KEY, JSON.stringify(avoidIds));
      renderPicks();
    }
    $('fantasy-player-search').value = '';
    box.classList.add('hidden');
    renderLocks();
  }));
}

function setStatus(message) { $('fantasy-status').textContent = message; }

function showPlanValue(plan) {
  const lockInfo = accountTeam && Number(plan.valueLoss) > 0 ? ` · 锁价损耗 $${plan.valueLoss.toFixed(1)}` : '';
  $('fantasy-account-summary').innerHTML = `${accountTeam ? '账号方案' : '方案预估'} · Value <b>${price(plan.value)}</b> · 余钱 <b>${price(plan.moneyRemaining)}</b>${lockInfo}`;
  $('fantasy-account-summary').classList.add('is-loaded');
}

function renderLocks() {
  const container = $('fantasy-locked-list');
  const items = lockedIds.map(id => data?.players.find(player => String(player.id) === id)).filter(Boolean);
  $('fantasy-lock-count').textContent = `${lockedIds.length} 人`;
  container.innerHTML = items.length ? items.map(player => `<div class="fantasy-lock-row">${avatarMarkup(player)}<span><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(teamLabel(player.team))} · ${data.rules.positionRules[String(player.position)]?.name ?? '—'} · ${price(player.cost)}</small></span><button type="button" data-unlock="${escapeHtml(player.id)}" aria-label="取消锁定">×</button></div>`).join('') : '<div class="fantasy-empty">还没有锁定球员</div>';
  container.querySelectorAll('[data-unlock]').forEach(button => button.addEventListener('click', () => {
    lockedIds = lockedIds.filter(id => id !== button.dataset.unlock);
    localStorage.setItem(LOCKS_KEY, JSON.stringify(lockedIds));
    renderLocks();
  }));
}

function renderPickResults() {
  const box = $('fantasy-pick-results');
  const query = $('fantasy-pick-search').value.trim().toLocaleLowerCase();
  if (!data || query.length < 1) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const items = data.players
    .filter(player => `${player.fullName} ${player.name} ${teamLabel(player.team)}`.toLocaleLowerCase().includes(query))
    .slice(0, 8);
  box.innerHTML = items.length ? items.map(player => {
    const id = String(player.id);
    const inWant = wantIds.includes(id), inAvoid = avoidIds.includes(id);
    return `<div class="fantasy-search-row fantasy-pick-row"><span><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(teamLabel(player.team))} · ${data.rules.positionRules[String(player.position)]?.name ?? '—'} · 场均 ${Number(player.ppg ?? 0).toFixed(1)}</small></span><strong>${price(player.cost)}</strong><span class="fantasy-pick-actions"><button type="button" class="is-want ${inWant ? 'is-on' : ''}" data-pick="want" data-id="${escapeHtml(player.id)}">${inWant ? '✓ ' : ''}想要</button><button type="button" class="is-avoid ${inAvoid ? 'is-on' : ''}" data-pick="avoid" data-id="${escapeHtml(player.id)}">${inAvoid ? '✓ ' : ''}不要</button></span></div>`;
  }).join('') : '<div class="fantasy-search-empty">没有匹配球员</div>';
  box.classList.remove('hidden');
  box.querySelectorAll('[data-pick]').forEach(button => button.addEventListener('click', () => addPick(button.dataset.pick, button.dataset.id)));
}

function renderPicks() {
  const paint = (listId, countId, ids, kind) => {
    const container = $(listId);
    if (!container) return;
    const items = ids.map(id => data?.players.find(player => String(player.id) === id)).filter(Boolean);
    $(countId).textContent = `${ids.length} / ${MAX_PICKS}`;
    container.innerHTML = items.length
      ? items.map(player => `<div class="fantasy-lock-row ${kind === 'want' ? 'is-want' : 'is-avoid'}">${avatarMarkup(player)}<span><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(teamLabel(player.team))} · ${data?.rules?.positionRules?.[String(player.position)]?.name ?? '—'} · ${price(player.cost)} · 场均 ${Number(player.ppg ?? 0).toFixed(1)}</small></span><button type="button" data-unpick="${kind}" data-id="${escapeHtml(player.id)}" aria-label="取消指定">×</button></div>`).join('')
      : `<div class="fantasy-empty">${kind === 'want' ? '还没有指定想要的球员' : '还没有指定不要的球员'}</div>`;
    container.querySelectorAll('[data-unpick]').forEach(button => button.addEventListener('click', () => removePick(kind, button.dataset.id)));
  };
  paint('fantasy-want-list', 'fantasy-want-count', wantIds, 'want');
  paint('fantasy-avoid-list', 'fantasy-avoid-count', avoidIds, 'avoid');
}

function addPick(kind, id) {
  const label = kind === 'want' ? '想要' : '不要';
  const list = kind === 'want' ? wantIds : avoidIds;
  if (list.includes(id)) {
    $('fantasy-pick-search').value = '';
    $('fantasy-pick-results').classList.add('hidden');
    return setStatus(`「${label}」里已经有他。要改判就点另一侧的按钮。`);
  }
  if (list.length >= MAX_PICKS) return setStatus(`「${label}」最多 ${MAX_PICKS} 人，请先取消一个再选。`);
  if (kind === 'want') { avoidIds = avoidIds.filter(item => item !== id); wantIds = [...wantIds, id]; }
  else { wantIds = wantIds.filter(item => item !== id); avoidIds = [...avoidIds, id]; }
  let unlocked = false;
  if (kind === 'avoid' && lockedIds.includes(id)) {
    lockedIds = lockedIds.filter(item => item !== id);
    localStorage.setItem(LOCKS_KEY, JSON.stringify(lockedIds));
    unlocked = true;
    renderLocks();
  }
  localStorage.setItem(WANT_KEY, JSON.stringify(wantIds));
  localStorage.setItem(AVOID_KEY, JSON.stringify(avoidIds));
  $('fantasy-pick-search').value = '';
  $('fantasy-pick-results').classList.add('hidden');
  renderPicks();
  const name = playerLabel(data?.players.find(player => String(player.id) === id));
  setStatus(`已${kind === 'want' ? '加入「想要」' : '加入「不要」'}：${name}${unlocked ? '（已同时取消锁定保留）' : ''}`);
}

function removePick(kind, id) {
  if (kind === 'want') wantIds = wantIds.filter(item => item !== id);
  else avoidIds = avoidIds.filter(item => item !== id);
  localStorage.setItem(WANT_KEY, JSON.stringify(wantIds));
  localStorage.setItem(AVOID_KEY, JSON.stringify(avoidIds));
  renderPicks();
}

async function loadAccount(runPlanner = true) {
  const id = $('fantasy-account-id').value.trim();
  if (!/^\d+$/.test(id)) return setStatus('请输入 NBA Fantasy 数字 ID。');
  localStorage.setItem(ACCOUNT_KEY, id);
  $('fantasy-account-load').disabled = true;
  $('fantasy-account-summary').textContent = '正在读取账号阵容…';
  try {
    if (!data) {
      await loadData();
      if (accountTeam?.id === id) return;
      if (!data) throw new Error('赛程和官方球员价格尚未载入，请先刷新后重试。');
    }
    const response = await fetch(`/api/nba-fantasy/team?teamId=${encodeURIComponent(id)}`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? '读取账号阵容失败');
    const roster = payload.picks.map(pick => {
      const player = data.players.find(item => String(item.id) === String(pick.element));
      if (!player) return null;
      return { ...player, sellingPrice: Number(pick.selling_price ?? pick.element_in_cost ?? player.cost), purchasePrice: Number(pick.purchase_price ?? pick.selling_price ?? player.cost) };
    }).filter(Boolean);
    if (roster.length !== data.rules.squadSize || new Set(roster.map(player => String(player.id))).size !== roster.length) throw new Error(`账号阵容人数或球员数据不完整（读取到 ${roster.length} 人，官方要求 ${data.rules.squadSize} 人）。`);
    const moneyBank = Number(payload.bank ?? 0);
    // 用全量 eventDirectory 查本周所有 event，修复周中早些时候已结束 event 不在未来 events 导致本周已用 FT 漏算的问题！
    const anchorWeek = data.events[0]?.gameweek
      ?? data.eventDirectory?.find(event => Number(event.id) === Number(payload.anchorEventId ?? payload.eventId))?.gameweek;
    const currentWeekAllEvents = new Set(
      (data.eventDirectory ?? data.events)
        .filter(event => String(event.gameweek) === String(anchorWeek))
        .map(event => Number(event.id)),
    );
    const weekTransfers = payload.transfersAvailable && anchorWeek
      ? payload.transfers.filter(transfer => currentWeekAllEvents.has(Number(transfer.event)))
      : null;
    // 若单日出现 >=4 笔转会，大概率本周开启了 Wildcard，此时剩余免费 FT 视为 0（提示用户可手改核对）
    const transfersUsed = weekTransfers == null ? null : weekTransfers.length;
    const freeTransfers = transfersUsed == null ? null : Math.max(0, Math.min(2, 2 - transfersUsed));
    const wallet = roster.reduce((sum, player) => sum + Number(player.sellingPrice ?? player.cost ?? 0), 0) + moneyBank;
    const lockedGain = roster.reduce((sum, player) => sum + Math.max(0, Number(player.cost ?? 0) - Number(player.sellingPrice ?? player.cost ?? 0)), 0);
    accountTeam = { id, roster, moneyBank, wallet, lockedGain, eventId: payload.eventId, freeTransfers, firstWeekFreeTransfers: freeTransfers };
    const value = Number(payload.teamValue) > 0 ? Number(payload.teamValue) : wallet - moneyBank;
    $('fantasy-budget').value = (wallet / 10).toFixed(1);
    $('fantasy-budget').max = (wallet / 10).toFixed(1);
    $('fantasy-budget').disabled = true;
    $('fantasy-budget').title = '总预算已按账号「十人卖价 + 银行」读取，不可手改';
    $('fantasy-first-ft').value = String(freeTransfers ?? data.rules.freeTransfersPerWeek ?? 2);
    syncFtNote();
    $('fantasy-account-summary').innerHTML = `当前阵容已载入 · 市值 <b>${price(value)}</b> · 银行 <b>${price(moneyBank)}</b> · 可变现预算 <b>${price(wallet)}</b>${lockedGain > 0 ? ` · 含锁价增值 <b>${price(lockedGain)}</b>` : ''} · 本周 FT <b>${freeTransfers ?? '请核对'}</b>`;
    $('fantasy-account-summary').classList.add('is-loaded');
    $('fantasy-status').textContent = `已载入账号 ${id} 的阵容`;
    if (runPlanner && data) generate();
  } catch (error) {
    accountTeam = null;
    $('fantasy-account-summary').textContent = error.message;
    $('fantasy-account-summary').classList.remove('is-loaded');
    $('fantasy-budget').disabled = false;
    $('fantasy-budget').title = '';
    if (data) {
      $('fantasy-budget').max = (data.rules.budget / 10).toFixed(1);
      $('fantasy-budget').value = (data.rules.budget / 10).toFixed(1);
    }
    $('fantasy-first-ft').value = String(data?.rules?.freeTransfersPerWeek ?? 2);
    syncFtNote();
    setStatus('账号阵容读取失败');
  } finally { $('fantasy-account-load').disabled = false; }
}

function generate() {
  if (!data) return loadData();
  const budgetValue = Number($('fantasy-budget').value);
  if (!accountTeam && (!Number.isFinite(budgetValue) || budgetValue <= 0 || budgetValue > data.rules.budget / 10)) {
    $('fantasy-status').textContent = `预算必须在 $0.1–$${(data.rules.budget / 10).toFixed(1)} 之间`;
    return;
  }
  const budget = accountTeam ? accountTeam.wallet : budgetValue * 10;
  const startEventId = Number($('fantasy-start-event').value) || data.events[0]?.id;
  const endEventId = Number($('fantasy-end-event').value) || null;
  const windowEvents = currentWindow();
  if (!windowEvents.length) {
    $('fantasy-status').textContent = '结束比赛日必须晚于起算比赛日';
    return;
  }
  const perWeek = data.rules.freeTransfersPerWeek ?? 2;
  const rawFt = $('fantasy-first-ft').value.trim();
  const firstFT = rawFt === '' ? perWeek : Math.max(0, Math.min(perWeek, Math.round(Number(rawFt) || 0)));
  const paidLimit = Math.max(0, Math.min(5, Math.round(Number($('fantasy-paid-limit').value) || 0)));
  const useWildcard = $('fantasy-wildcard-use').checked;
  const useAllStar = $('fantasy-allstar-use').checked;
  const wildcardEventId = useWildcard ? (Number($('fantasy-wildcard-event').value) || null) : null;
  $('fantasy-first-ft').value = String(firstFT);
  $('fantasy-generate').disabled = true;
  syncFtNote();
  const windowLabel = `${eventLabel(windowEvents[0])} → ${eventLabel(windowEvents[windowEvents.length - 1])}`;
  $('fantasy-status').textContent = `正在规划 ${windowLabel}（${windowEvents.length} 个比赛日）`;
  $('fantasy-results').innerHTML = '<div class="fantasy-calculating"><span class="loader"></span><b>正在搜索满足预算、2换2联动和赛程限制的方案…</b></div>';
  const worker = new Worker(new URL('./fantasy-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data: result }) => {
    worker.terminate();
    try {
      if (result.error) throw new Error(result.error);
      $('fantasy-status').textContent = `已生成 ${result.plans.length} 个差异化方案 · 窗口 ${result.window?.startLabel ?? ''} → ${result.window?.endLabel ?? ''}`;
      selectedPlanIndex = 0;
      if (result.plans[0]) showPlanValue(result.plans[0]);
      $('fantasy-results').innerHTML = result.plans.length ? `<div class="fantasy-plan-tabs" role="tablist" aria-label="阵容方案">${result.plans.map((plan, index) => `<button type="button" role="tab" aria-selected="${index === selectedPlanIndex}" class="fantasy-plan-tab ${index === selectedPlanIndex ? 'active' : ''}" data-plan="${index}"><span>方案 0${index + 1}${index === 0 ? ' · 推荐' : ''} · 净 ${plan.netPoints.toFixed(0)}分</span><b>${escapeHtml(plan.title)}</b></button>`).join('')}</div><div class="fantasy-plan-view" role="tabpanel">${renderPlan(result.plans[selectedPlanIndex], selectedPlanIndex, result.rules, result.window)}</div>` : '<div class="fantasy-empty">当前条件下没有可用方案。</div>';
      updateNextActionCountdown();
      $('fantasy-results').querySelectorAll('[data-plan]').forEach(button => button.addEventListener('click', () => {
        selectedPlanIndex = Number(button.dataset.plan);
        showPlanValue(result.plans[selectedPlanIndex]);
        $('fantasy-results').querySelectorAll('[data-plan]').forEach(tab => { const active = tab === button; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); });
        $('fantasy-results').querySelector('.fantasy-plan-view').innerHTML = renderPlan(result.plans[selectedPlanIndex], selectedPlanIndex, result.rules, result.window);
        updateNextActionCountdown();
        bindDailyToggle();
      }));
      bindDailyToggle();
    } catch (error) {
      $('fantasy-status').textContent = '需要调整规划条件';
      $('fantasy-results').innerHTML = `<div class="fantasy-error"><b>暂时无法补齐阵容</b><span>${escapeHtml(error.message)}</span></div>`;
    } finally { $('fantasy-generate').disabled = false; }
  };
  worker.onerror = event => {
    worker.terminate();
    $('fantasy-status').textContent = '方案计算失败';
    $('fantasy-results').innerHTML = `<div class="fantasy-error"><b>暂时无法生成方案</b><span>${escapeHtml(event.message || '请刷新页面后重试。')}</span></div>`;
    $('fantasy-generate').disabled = false;
  };
  worker.postMessage({
    data, options: {
      lockedIds, wantIds, avoidIds, budget, startEventId, endEventId, wildcardEventId, paidLimit, useWildcard, useAllStar,
      firstWeekFreeTransfers: firstFT,
      ...(accountTeam ? { initialRoster: accountTeam.roster, moneyBank: accountTeam.moneyBank } : {}),
    },
  });
}

/** 顶部首屏：下一截止日 · 立即行动指令卡片 */
function renderNextActionCard(plan) {
  const act = plan.nextAction;
  if (!act) return '';
  const isHold = act.actionType === 'hold';
  const isTransfer = act.actionType === 'transfer';
  const badgeClass = isHold ? 'is-hold' : act.actionType === 'wildcard' || act.actionType === 'allstar' ? 'is-chip' : 'is-transfer';
  const badgeText = isHold
    ? (accountTeam ? '本轮按兵不动 · 保留 FT' : '首日新建阵容 · 无需转会')
    : act.actionType === 'wildcard'
      ? '本轮开启 Wildcard 重建'
      : act.actionType === 'allstar'
        ? '本轮开启 All-Star 租借'
        : `本轮立即执行 ${act.transfers.length} 笔转会`;

  const movesHtml = isTransfer
    ? `<div class="fantasy-action-moves">${act.transfers.map(tr => `<div class="fantasy-action-move"><span>卖出 <b class="is-clickable" data-explain-player="${escapeHtml(tr.from.id)}" data-explain-event="${escapeHtml(act.eventId)}">${escapeHtml(tr.from.name)}</b> <small>(${price(tr.from.cost)})</small></span><i>→</i><span>买入 <b class="is-clickable" data-explain-player="${escapeHtml(tr.to.id)}" data-explain-event="${escapeHtml(act.eventId)}">${escapeHtml(tr.to.name)}</b> <small>(${price(tr.to.cost)})</small></span><em class="${tr.paid ? 'is-paid' : tr.kind === 'package' ? 'is-package' : ''}">${tr.paid ? `付费 -${tr.cost}` : tr.kind === 'package' ? '2FT 联动' : '免费 FT'}</em></div>`).join('')}</div>`
    : isHold
      ? `<p class="fantasy-action-hint">${accountTeam ? `当前十人直接应对 ${escapeHtml(act.eventLabel)} 已是最优，保留本周剩余 ${act.ftAfter} 个免费 FT 留给后续比赛日调仓。` : `新赛季建队首日，直接按下方十人建队并排出以下 5 人首发即可。`}</p>`
      : `<p class="fantasy-action-hint">本轮触发芯片操作，详见下方芯片规划卡片中的完整买卖明细。</p>`;

  const starterChips = (act.starters ?? []).map(p =>
    `<button type="button" class="fantasy-lineup-chip is-starter" data-explain-player="${escapeHtml(p.id)}" data-explain-event="${escapeHtml(act.eventId)}" title="点击查看预测分依据"><b>${escapeHtml(p.name)}</b><small>${escapeHtml(team(p.team)?.shortName ?? '')} · ${p.projection}</small></button>`,
  ).join('');
  const benchChips = (act.bench ?? []).map(p =>
    `<button type="button" class="fantasy-lineup-chip is-bench" data-explain-player="${escapeHtml(p.id)}" data-explain-event="${escapeHtml(act.eventId)}" title="点击查看预测分依据"><b>${escapeHtml(p.name)}</b><small>${escapeHtml(team(p.team)?.shortName ?? '')} · ${p.hasGame ? `替补 ${p.projection}` : '无赛'}</small></button>`,
  ).join('');

  return `<section class="fantasy-next-action ${badgeClass}">
    <div class="fantasy-next-head">
      <div>
        <span class="eyebrow">NEXT DEADLINE ACTION · ${escapeHtml(act.eventLabel)}</span>
        <h3>下一截止日行动指令 <span class="fantasy-action-badge ${badgeClass}">${badgeText}</span></h3>
      </div>
      <div class="fantasy-next-meta">
        <span id="fantasy-next-countdown" class="fantasy-countdown" data-deadline="${escapeHtml(act.deadline ?? '')}"></span>
        <small>截止：北京时间 ${escapeHtml(bjtTime(act.deadline))} · 本轮预计 <b>${act.expectedPoints}</b> 分 · 余钱 ${price(act.moneyBankAfter)}</small>
      </div>
    </div>
    ${movesHtml}
    <div class="fantasy-next-lineup">
      <div><small>本轮推荐首发（${act.starters.length}/5 · 点击球员看依据）</small><div class="fantasy-chip-row">${starterChips || '<span class="muted">暂无可排首发</span>'}</div></div>
      <div><small>本轮替补席（${act.bench.length} 人）</small><div class="fantasy-chip-row">${benchChips || '<span class="muted">—</span>'}</div></div>
    </div>
  </section>`;
}

function renderWildcard(plan) {
  const result = plan.wildcard;
  if (!result) return '';
  const head = '<div class="fantasy-section-title"><b>Wildcard 规划</b><span>官方 3 次/赛季 · 开卡当日所有转会免费且阵容保留</span></div>';
  const wrap = body => `<div class="fantasy-plan-section fantasy-wildcard-section">${head}${body}</div>`;
  if (!result.requested) {
    return wrap('<p class="fantasy-week-note">本次没有勾选「使用 Wildcard」，所以不评估开卡时机。想比较开卡收益，勾上再算一次即可。</p>');
  }
  if (!result.evaluated) {
    return wrap(`<p class="fantasy-week-note">「赛程拉满」「保值机动」两个模式不评估开卡时机——请看「得分优先」或「稳健排满」方案的开卡对比${result.pinned ? '；你指定的开卡日已在那边生效' : ''}。</p>`);
  }
  if (result.adopted && plan.wildcardDetail) {
    const detail = plan.wildcardDetail;
    const brief = player => `<div class="fantasy-wildcard-player is-clickable" data-explain-player="${escapeHtml(player.id)}">${avatarMarkup(player)}<span><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(team(player.team)?.shortName ?? '')} · ${price(player.cost)}</small></span></div>`;
    const byConstraint = result.reason === 'constraint';
    const byPinned = result.reason === 'pinned';
    const headText = byPinned
      ? `按你指定的轮次，在 ${escapeHtml(detail.eventLabel ?? '')} 开 Wildcard`
      : byConstraint ? `为了让指定球员入队，建议在 ${escapeHtml(detail.eventLabel ?? '')} 开 Wildcard` : `建议在 ${escapeHtml(detail.eventLabel ?? '')} 开 Wildcard`;
    const gainText = byPinned
      ? `该轮次净得分 ${result.bestNet ?? '—'}（不开卡基准 ${result.baseNet ?? '—'}）`
      : `比不开多 ${result.gain >= 0 ? '+' : ''}${result.gain} 分`;
    const rebuildNote = detail.forced
      ? '这一天重建后没能比现有阵容更优，所以阵容保持不变——卡已经开了，转会仍然全部免费。'
      : `开出后当天可免费重排整队：卖出 ${detail.sold.length} 人、买入 ${detail.bought.length} 人、保留 ${detail.keep.length} 人，不消耗任何 FT，也不占用「扣分换人」额度。`;
    return wrap(`<div class="fantasy-wildcard-card is-adopted"><div class="fantasy-wildcard-head"><b>${headText}</b><span>${gainText}</span></div><p class="fantasy-week-note">${rebuildNote}可支配 ${price(detail.wallet)}（十人卖价 + 银行）· 重建花费 ${price(detail.spend)} · 结余 ${price(detail.bank)}。</p><div class="fantasy-wildcard-pairs"><div class="fantasy-wildcard-col"><b>卖出 ${detail.sold.length} 人</b>${detail.sold.map(brief).join('') || '<small>无</small>'}</div><div class="fantasy-wildcard-col"><b>买入 ${detail.bought.length} 人</b>${detail.bought.map(brief).join('') || '<small>无</small>'}</div></div>${detail.keep.length ? `<p class="fantasy-week-note">继续持有：${detail.keep.map(player => escapeHtml(playerLabel(player))).join('、')}</p>` : ''}${renderWildcardOptions(result)}</div>`);
  }
  if (result.suggestion) {
    return wrap(`<div class="fantasy-wildcard-card"><div class="fantasy-wildcard-head"><b>已勾选，但这次开卡没有正收益</b><span>最佳时机 ${result.gain >= 0 ? '+' : ''}${result.gain} 分</span></div><p class="fantasy-week-note">最好的一天是 ${escapeHtml(result.suggestion.eventLabel ?? '')}，净得分 ${result.bestNet}，反而不如照常转会（${result.baseNet}）。野卡一赛季只有 3 张，这种情况先留着；如果现实里已经开卡了，把「Wildcard 开启比赛日」选成那天即可。</p>${renderWildcardOptions(result)}</div>`);
  }
  return wrap('<p class="fantasy-week-note">当前规划窗口内没有可用的野卡时间窗（官方窗口为 event 2–39 / 40–103 / 104–159）。</p>');
}

function renderWildcardOptions(result) {
  const options = result.options ?? [];
  if (options.length < 2) return '';
  return `<p class="fantasy-week-note">候选开卡日（相对「不开卡」的净得分差）：${options.map(option => `${escapeHtml(option.eventLabel ?? '')} ${option.gain >= 0 ? '+' : ''}${option.gain}`).join(' · ')}</p>`;
}

function renderAllStar(plan) {
  const info = plan.allStar;
  if (!info) return '';
  const brief = player => `<div class="fantasy-wildcard-player is-clickable" data-explain-player="${escapeHtml(player.id)}">${avatarMarkup(player)}<span><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(team(player.team)?.shortName ?? '')} · ${price(player.cost)} · 预测 ${player.projection}</small></span></div>`;
  return `<div class="fantasy-plan-section fantasy-allstar-section"><div class="fantasy-section-title"><b>All-Star 补位</b><span>全季 1 次 · 单日租借整队，下个截止日自动还原</span></div>
    <div class="fantasy-wildcard-card is-adopted fantasy-allstar-card"><div class="fantasy-wildcard-head"><b>建议在 ${escapeHtml(info.eventLabel)} 用 All-Star</b><span>+${info.gain} 分</span></div>
    <p class="fantasy-week-note">那天按现在的阵容只能排 ${info.startersBefore} 人（${info.pointsBefore} 分）；租借整套临时阵容后可以排满 5 人、拿 ${info.pointsAfter} 分。可支配 ${price(info.wallet)}、租借阵容花费 ${price(info.spend)}，其中 ${info.kept} 人本来就在你队里。用完这一天，阵容自动还原，不影响后续比赛日、也不动银行。</p>
    <div class="fantasy-wildcard-col"><b>租借首发 ${info.lineup.length} 人</b>${info.lineup.map(brief).join('')}</div></div></div>`;
}

function renderScoreAnchor(plan) {
  const bench = data?.benchmarks;
  const days = Math.max(1, plan.possibleDays);
  const perDay = plan.points / days;
  const perWeek = plan.weekly?.length ? plan.points / plan.weekly.length : perDay * 6.5;
  const parts = [`本方案 ${days} 个比赛日合计 <b>${plan.points.toFixed(1)}</b> 分，日均 <b>${perDay.toFixed(1)}</b>、约每周 <b>${perWeek.toFixed(0)}</b> 分。`];
  if (bench?.best5Average) {
    parts.push(`同口径实测：过去 ${bench.settledEvents} 个已结算比赛日，「当天实际最高 5 人」平均 <b>${bench.best5Average}</b> 分（中位 ${bench.best5Median}）。本方案日均是它的 <b>${((perDay / bench.best5Average) * 100).toFixed(0)}%</b>。`);
  }
  return `<p class="fantasy-score-anchor">${parts.join(' ')}</p>`;
}

function renderConstraints(plan) {
  const result = plan.constraints;
  if (!result) return '';
  const chip = (player, ok, okText, badText) => `<span class="fantasy-pick-chip ${ok ? 'is-ok' : 'is-bad'} is-clickable" data-explain-player="${escapeHtml(player.id)}"><b>${escapeHtml(player.name)}</b><small>${ok ? okText : badText}</small></span>`;
  const want = result.want.map(player => chip(player, player.included, '已在阵容', '未纳入')).join('');
  const avoid = result.avoid.map(player => chip(player, player.excluded, '已排除', '仍在阵中')).join('');
  const unmet = [...result.want.filter(player => !player.included), ...result.avoid.filter(player => !player.excluded)];
  return `<div class="fantasy-plan-section fantasy-constraint-section"><div class="fantasy-section-title"><b>指定球员</b><span>你手动点名的强制条件 · 已按最终十人阵容逐条核对</span></div><div class="fantasy-pick-chips">${want}${avoid}</div>${unmet.length ? `<p class="fantasy-week-note is-warn">有 ${unmet.length} 条没兑现。常见原因是：预算不够、该球队已经有 2 人、同位置名额被锁定球员占满、该球员长期伤停无法出场，或本周 FT 与扣分换人额度都用完了。</p>` : ''}</div>`;
}

function renderWeekPlan(week) {
  const used = week.used ?? 0;
  const left = week.remaining ?? 0;
  const cover = week.coverUsed ?? 0;
  const pkg = week.packageUsed ?? 0;
  const state = left === 0
    ? '已打光'
    : (week.hasFuture ? `剩 ${left} · 剩余赛程已是最优组合` : `剩 ${left} · 规划窗口到此结束`);
  const head = `本周初 ${week.available} 个免费转会 · 已用 ${used}${pkg ? `（含 ${pkg} 笔联动打包）` : ''}${cover ? `（含 ${cover} 笔补人）` : ''} · ${state}${week.paidThisWeek ? ` · 付费 ${week.paidThisWeek} 次` : ''}`;
  const rows = week.transfers.map(idea => {
    const isCover = idea.kind === 'cover';
    const isPackage = idea.kind === 'package';
    const tag = idea.paid ? `付费 −${idea.cost} 分` : isPackage ? '联动打包 · 2FT' : (isCover ? '补人 · FT' : `FT ${idea.order}`);
    const reason = isPackage
      ? `一降一升联动：与「${escapeHtml(idea.packagePartner ?? '')}」组合使用 2 个免费 FT，两笔合计使剩余赛程预测得分 +${idea.packageTotalGain} 分（排满日 ${idea.weekFullDaysBefore} → ${idea.weekFullDaysAfter}）。`
      : isCover
        ? `补人优先：这笔换人让后面多排满 ${Math.max(1, idea.addedFullDays)} 天（首发人次 +${Math.max(1, idea.addedSlots)}），剩余赛程预测得分 ${idea.addedPoints >= 0 ? '+' : ''}${idea.addedPoints}。`
        : `剩余赛程预测得分 ${idea.paid ? `+${idea.addedPoints} − ${idea.cost}（付费）` : `+${idea.addedPoints}`}${idea.valueLoss > 0 ? `（含卖出锁价损耗 $${(idea.valueLoss / 10).toFixed(1)}）` : ''}；该名额首发场次 ${idea.slotStartsBefore} → ${idea.slotStartsAfter}；排满日 ${idea.weekFullDaysBefore} → ${idea.weekFullDaysAfter}。`;
    return `<div class="fantasy-transfer-row${isCover ? ' is-cover' : ''}${isPackage ? ' is-package' : ''}"><div class="fantasy-transfer-meta"><b>${escapeHtml(idea.eventLabel)} 开赛前</b><small class="${idea.paid ? 'is-paid' : isPackage ? 'is-package' : (isCover ? 'is-cover' : '')}">${tag}</small></div><div class="fantasy-transfer-pair"><span class="fantasy-transfer-player is-clickable" data-explain-player="${escapeHtml(idea.from.id)}" data-explain-event="${escapeHtml(idea.event?.id ?? '')}">${avatarMarkup(idea.from)}<span><b>${escapeHtml(playerLabel(idea.from))}</b><small>${escapeHtml(teamLabel(idea.from.team))} · 卖价 ${price(idea.from.sellingPrice ?? idea.from.cost)}</small></span></span><i>→</i><span class="fantasy-transfer-player is-clickable" data-explain-player="${escapeHtml(idea.to.id)}" data-explain-event="${escapeHtml(idea.event?.id ?? '')}">${avatarMarkup(idea.to)}<span><b>${escapeHtml(playerLabel(idea.to))}</b><small>${escapeHtml(teamLabel(idea.to.team))} · 买价 ${price(idea.to.cost)}</small></span></span></div><small class="fantasy-transfer-reason">${reason}</small></div>`;
  }).join('');
  const empty = left
    ? `<p class="fantasy-week-note">这周没有更优换人：剩下的 ${left} 个名额无论怎么花都会掉分或减少排满日。<b>官方不结转</b>，下周照样重置为 ${week.nextWeekAvailable ?? 2} 个。</p>`
    : '<p class="fantasy-week-note">本周名额已全部高效用完。</p>';
  const teamChips = week.targets.map(item => {
    const heat = item.games >= 4 ? 'is-hot-schedule' : item.games <= 2 ? 'is-cold-schedule' : '';
    return `<span class="${heat}"><b>${escapeHtml(item.team.shortName)}</b> ${item.games} 场${item.games >= 4 ? ' 🔥' : ''}${item.held ? ` · 阵中 ${item.held} 人` : ''}</span>`;
  }).join('');
  return `<div class="fantasy-week-plan"><div class="fantasy-week-head"><b>${escapeHtml(week.name)} · ${week.events.length} 个比赛日</b><span>${head}</span></div><div class="fantasy-week-outcome"><b>${week.fullDays}/${week.events.length}</b> 天排满 5 人 <span>· ${week.appearances} 个首发席位</span></div><div class="fantasy-team-chips">${teamChips}</div>${week.transfers.length ? `<div class="fantasy-transfer-list"><b>具体转会安排 · 点击球员可看预测依据</b>${rows}</div>` : empty}</div>`;
}

function renderPlan(plan, index, rules, windowInfo) {
  const events = plan.daily.map(day => day.event);
  const ftUsed = plan.weekly.reduce((sum, week) => sum + (week.used ?? 0), 0);
  const ftQuota = plan.weekly.reduce((sum, week) => sum + (week.available ?? 0), 0);
  const ftNote = ftQuota
    ? `免费 FT 共 ${ftQuota} 个、已用 ${ftUsed} 个（不结转）· 支持同日 2FT 一降一升联动 · 付费转会需净增益覆盖 100 分成本`
    : '免费 FT 每周重置、不结转 · 付费转会需净增益覆盖 100 分成本';
  const positionNameOf = player => rules.positionRules[String(player.position)]?.name ?? '阵容球员';
  const groups = new Map();
  for (const player of plan.roster) {
    const position = positionNameOf(player);
    if (!groups.has(position)) groups.set(position, []);
    groups.get(position).push(player);
  }
  let slotPlayers = [...groups.values()].flat();
  const timeline = [];
  const alignRoster = incoming => {
    const pools = new Map();
    for (const player of incoming) {
      const key = positionNameOf(player);
      if (!pools.has(key)) pools.set(key, []);
      pools.get(key).push(player);
    }
    return [...groups].flatMap(([position, rows]) => {
      const source = pools.get(position) ?? [];
      return rows.map((_, rowIndex) => source[rowIndex] ?? null);
    });
  };
  let prevWeekKey = null;
  events.forEach((event, dayIdx) => {
    const wk = String(event.gameweek ?? '');
    const isWeekBoundary = prevWeekKey !== null && wk !== prevWeekKey;
    prevWeekKey = wk;
    const wildcard = plan.daily[dayIdx]?.wildcard;
    if (wildcard) {
      slotPlayers = alignRoster(wildcard.afterRoster ?? []);
      timeline.push({ type: 'wildcard', dayIndex: dayIdx, wildcard, slotPlayers: slotPlayers.slice(), weekStart: isWeekBoundary });
      return;
    }
    for (const [transferIndex, transfer] of (plan.daily[dayIdx]?.transfers ?? []).entries()) {
      const sIdx = slotPlayers.findIndex(player => player && String(player.id) === String(transfer.from.id));
      if (sIdx >= 0) slotPlayers[sIdx] = transfer.to;
      timeline.push({ type: 'transfer', dayIndex: dayIdx, transfer, transferIndex, slotPlayers: slotPlayers.slice(), incomingSlotIndex: sIdx, weekStart: isWeekBoundary && transferIndex === 0 });
    }
    timeline.push({ type: 'event', dayIndex: dayIdx, event, slotPlayers: slotPlayers.slice(), weekStart: isWeekBoundary && !(plan.daily[dayIdx]?.transfers?.length) });
  });

  const scheduleHead = timeline.map(step => {
    const wkCls = step.weekStart ? ' is-week-start' : '';
    if (step.type === 'transfer') {
      const tag = step.transfer.kind === 'package' ? '2FT联动' : step.transfer.paid ? '付费' : `FT ${step.transferIndex + 1}`;
      return `<div class="planner-event-head planner-transfer-head${wkCls}"><b>转会后阵容</b><small>${escapeHtml(eventLabel(events[step.dayIndex]))} · ${tag}</small></div>`;
    }
    if (step.type === 'wildcard') {
      return `<div class="planner-event-head planner-wildcard-head${wkCls}"><b>野卡重建</b><small>${escapeHtml(step.wildcard.eventLabel ?? '')} · 全免费</small></div>`;
    }
    return `<div class="planner-event-head${wkCls}"><b>${escapeHtml(eventLabel(step.event))}</b><small>${shortDate(step.event.deadline)}</small></div>`;
  }).join('');

  let slotIndex = 0;
  const scheduleRows = [...groups].map(([position, players]) => `<div class="planner-position ${/Back Court|后卫|后场/i.test(position) ? 'back-group' : 'front-group'}" style="grid-column:1/-1">${escapeHtml(position)} <small>${players.length} 人 · 点击球员或比赛格查看预测拆解</small></div>${players.map(initialPlayer => {
    const rowSlotIndex = slotIndex++;
    const held = lockedIds.includes(String(initialPlayer.id));
    const specified = wantIds.includes(String(initialPlayer.id));
    const cells = timeline.map(step => {
      const wkCls = step.weekStart ? ' is-week-start' : '';
      const day = plan.daily[step.dayIndex];
      if (step.type === 'transfer') {
        const player = step.slotPlayers[rowSlotIndex];
        const incoming = step.incomingSlotIndex === rowSlotIndex;
        if (!player) return `<div class="planner-event-cell planner-roster-snapshot ${incoming ? 'incoming' : ''}${wkCls}">—</div>`;
        return `<div class="planner-event-cell planner-roster-snapshot is-clickable ${incoming ? 'incoming' : ''}${wkCls}" data-explain-player="${escapeHtml(player.id)}" data-explain-event="${escapeHtml(day.event?.id ?? '')}">${avatarMarkup(player)}<span class="planner-snapshot-ident"><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(team(player.team)?.shortName ?? '')} · ${price(player.cost)}</small></span></div>`;
      }
      if (step.type === 'wildcard') {
        const player = step.slotPlayers[rowSlotIndex];
        if (!player) return `<div class="planner-event-cell planner-roster-snapshot is-wildcard${wkCls}">—</div>`;
        const incoming = !plan.roster.some(item => String(item.id) === String(player.id));
        return `<div class="planner-event-cell planner-roster-snapshot is-wildcard is-clickable ${incoming ? 'incoming' : ''}${wkCls}" data-explain-player="${escapeHtml(player.id)}" data-explain-event="${escapeHtml(day.event?.id ?? '')}">${avatarMarkup(player)}<span class="planner-snapshot-ident"><b>${escapeHtml(playerLabel(player))}</b><small>${escapeHtml(team(player.team)?.shortName ?? '')} · ${price(player.cost)}</small></span></div>`;
      }
      const player = step.slotPlayers[rowSlotIndex];
      if (!player) return `<div class="planner-event-cell${wkCls}">—</div>`;
      const match = day.games.find(game => String(game.home) === String(player.team) || String(game.away) === String(player.team));
      const opponentId = match ? (String(match.home) === String(player.team) ? match.away : match.home) : null;
      const opponent = opponentId ? team(opponentId)?.shortName ?? '赛' : '';
      const isStarter = day.starters?.some(st => String(st.id) === String(player.id));
      const starterInfo = day.starters?.find(st => String(st.id) === String(player.id));
      return `<div class="planner-event-cell ${match ? 'has-game is-clickable ' + (String(match.home) === String(player.team) ? 'is-home' : 'is-away') + (isStarter ? ' is-starting' : ' is-benched') : ''}${wkCls}" ${match ? `data-explain-player="${escapeHtml(player.id)}" data-explain-event="${escapeHtml(step.event.id)}" title="${isStarter ? `首发 · 预计 ${starterInfo?.projection ?? ''} 分` : '有比赛（替补）'} · 点击查看依据"` : ''}>${match ? `<b>${escapeHtml(opponent)}</b><small>${isStarter ? `${starterInfo?.projection ?? ''}` : (String(match.home) === String(player.team) ? '主·替' : '客·替')}</small>` : '—'}</div>`;
    }).join('');
    return `<div class="planner-player is-clickable ${held ? 'is-locked' : ''}${specified ? ' is-want' : ''}" data-explain-player="${escapeHtml(initialPlayer.id)}" title="点击查看基准预测拆解">${avatarMarkup(initialPlayer)}<span><b>${escapeHtml(playerLabel(initialPlayer))}</b><small>${escapeHtml(team(initialPlayer.team)?.shortName ?? '')} · ${price(initialPlayer.cost)} · 基准 ${initialPlayer.projection ?? '—'}${held ? ' · 锁定' : ''}${specified ? ' · 指定' : ''}</small></span></div>${cells}`;
  }).join('')}`).join('');

  const dailySummary = `<div class="planner-position planner-summary-label" style="grid-column:1">当日首发 / 预计分</div>${timeline.map(step => {
    const wkCls = step.weekStart ? ' is-week-start' : '';
    if (step.type === 'transfer') return `<div class="planner-event-cell planner-summary-cell planner-roster-snapshot${wkCls}">阵容快照</div>`;
    if (step.type === 'wildcard') return `<div class="planner-event-cell planner-summary-cell planner-roster-snapshot is-wildcard${wkCls}">野卡重建</div>`;
    const d = plan.daily[step.dayIndex];
    return `<div class="planner-event-cell planner-summary-cell${wkCls}"><b>${d.starters.length}/5</b><small>${d.points.toFixed(0)}分</small></div>`;
  }).join('')}`;

  const columnWidths = timeline.map(step => step.type === 'event' ? '82px' : '160px').join(' ');
  const schedule = `<div class="fantasy-planner-scroll"><div class="fantasy-planner-grid" style="--planner-columns:${columnWidths}"><div class="planner-corner"><b>初始阵容 / 赛程演进</b><small>深色格=当日首发并显示预计分；浅色格=当日替补</small></div>${scheduleHead}${scheduleRows}${dailySummary}</div></div>`;
  const weekly = plan.weekly.map(renderWeekPlan).join('');
  const daily = plan.daily.map(day => {
    const matchups = day.games.map(game => `${team(game.away)?.shortName ?? '—'} @ ${team(game.home)?.shortName ?? '—'}`).join('、');
    return `<div class="fantasy-day-row"><span><b>${escapeHtml(day.event.name)}</b><small>${shortDate(day.event.deadline)} · ${day.games.length} 场 NBA 比赛</small>${day.transfers?.length ? `<small class="fantasy-day-transfer">${day.transfers.map(item => `${escapeHtml(playerLabel(item.from))} → ${escapeHtml(playerLabel(item.to))}`).join('；')}</small>` : ''}</span><span class="fantasy-day-starters">${day.starters.map(player => `<i class="is-clickable ${player.locked ? 'locked' : ''}" data-explain-player="${escapeHtml(player.id)}" data-explain-event="${escapeHtml(day.event.id)}">${escapeHtml(player.name)} <small>${escapeHtml(team(player.team)?.shortName ?? '')} · ${player.projection}</small></i>`).join('') || '没有可排球员'}</span><strong class="${day.full ? 'full' : 'short'}">${5 - day.missing}/5</strong><small class="fantasy-matchups">${escapeHtml(matchups || '暂无比赛')}</small></div>`;
  }).join('');

  return `<article class="fantasy-plan ${index === 0 ? 'recommended' : ''}">
    <div class="fantasy-plan-head"><div><span class="fantasy-plan-kicker">${index === 0 ? '推荐方案' : '差异化方案'}</span><h2>${escapeHtml(plan.title)}</h2><p>${escapeHtml(plan.description)}</p></div><span class="fantasy-plan-budget">期末余钱<strong>${price(plan.budgetLeft)}</strong></span></div>
    ${renderNextActionCard(plan)}
    <div class="fantasy-metrics"><div class="is-primary"><small>预计净得分</small><b>${plan.netPoints.toFixed(1)}</b></div><div><small>预计总分</small><b>${plan.points.toFixed(1)}</b></div><div><small>扣分换人（次）</small><b>${plan.paidTransfers ?? 0} / ${plan.paidLimit ?? 0}</b><small>每周上限${plan.transferCost ? ` · 共扣 ${plan.transferCost} 分` : ''}</small></div><div><small>排满 5 人的比赛日</small><b>${plan.fullDays} / ${plan.possibleDays}</b></div><div><small>日均预估</small><b>${(plan.points / Math.max(1, plan.possibleDays)).toFixed(1)}</b><small>${plan.possibleDays} 个比赛日</small></div><div><small>总首发人次</small><b>${plan.appearances}</b></div></div>
    ${renderScoreAnchor(plan)}${renderConstraints(plan)}${renderAllStar(plan)}${renderWildcard(plan)}
    <div class="fantasy-plan-section planner-section"><div class="fantasy-section-title"><b>阵容赛程演进表</b><span>${windowInfo ? `规划窗口 ${escapeHtml(windowInfo.startLabel)} → ${escapeHtml(windowInfo.endLabel)} · ${windowInfo.days} 个比赛日 · 竖线分隔各 Gameweek` : '比赛日显示对手与预计分；转会列显示阵容快照'}</span></div>${schedule}</div>
    <div class="fantasy-plan-section"><div class="fantasy-section-title"><b>每周转会计划</b><span>${ftNote}</span></div>${weekly}</div>
    <button class="fantasy-expand" data-expand>查看每天首发安排</button><div class="fantasy-daily hidden">${daily}</div>
  </article>`;
}

function bindDailyToggle() {
  $('fantasy-results').querySelector('[data-expand]')?.addEventListener('click', button => {
    const card = button.currentTarget.closest('.fantasy-plan');
    card.querySelector('.fantasy-daily').classList.toggle('hidden');
    button.currentTarget.textContent = card.querySelector('.fantasy-daily').classList.contains('hidden') ? '查看每天首发安排' : '收起每天首发安排';
  });
}
