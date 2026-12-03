#!/usr/bin/env node
/**
 * 增量采集 fantasynba.cn 移动端公开赛果与首发阵容（/mobile/schedule/?w=N + /mobile/scorebox/?id=...）
 *
 * 用途：
 * 1. 获取本赛季每场 NBA 比赛的精确 5 人首发组合（starter=true）、比分胜负与分差；
 * 2. 同时保存原站「梦幻积分」与按六项技术统计精确换算的「BAO5 官方积分」
 *    （PTS + 1.2*REB + 1.5*AST + 3*STL + 3*BLK - TOV），彻底消除算分公式差异；
 * 3. 通过英文名归一化（name-map.mjs + en-names.json + 新秀按需补全）映射到 BAO5 官方球员 ID，
 *    供模型分析「首发组合趋势、球队老大在/不在、个人背靠背、分距赔率与球队胜负」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normEn, normCn } from './name-map.mjs';
import { TEAM_CN_TO_ABBR } from './matchup.mjs';
import { calcBao5Score } from '../../src/model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../..');
const STORE_PATH = path.join(here, 'season-scoreboxes.json');
const EN_NAMES_PATH = path.join(here, 'raw', 'en-names.json');
const BASE = 'http://www.fantasynba.cn';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const CONCURRENCY = 5;
const DELAY_MS = 120;

const TEAM_ALIASES = {
  ...TEAM_CN_TO_ABBR,
  '76人': 'PHI', '费城76人': 'PHI', '开拓者': 'POR', '独行侠': 'DAL', '小牛': 'DAL',
  '森林狼': 'MIN', '凯尔特人': 'BOS', '雷霆': 'OKC', '快船': 'LAC', '湖人': 'LAL',
  '勇士': 'GSW', '国王': 'SAC', '太阳': 'PHX', '灰熊': 'MEM', '鹈鹕': 'NOP',
  '马刺': 'SAS', '火箭': 'HOU', '掘金': 'DEN', '爵士': 'UTA', '公牛': 'CHI',
  '骑士': 'CLE', '活塞': 'DET', '步行者': 'IND', '雄鹿': 'MIL', '老鹰': 'ATL',
  '黄蜂': 'CHA', '热火': 'MIA', '魔术': 'ORL', '奇才': 'WAS', '篮网': 'BKN',
  '尼克斯': 'NYK', '猛龙': 'TOR',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const txt = html => String(html ?? '').replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
const num = v => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

async function fetchHtml(pathname) {
  const url = pathname.startsWith('http') ? pathname : `${BASE}${pathname}`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Referer: `${BASE}/mobile/`,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await sleep(400 * (attempt + 1));
    }
  }
  throw lastErr;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** 解析单个 /mobile/scorebox/?id=... 页面 */
export function parseScoreboxHtml(gameId, html) {
  const clean = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  const schedMatch = clean.match(/<div class="schedule">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/i)
    ?? clean.match(/<div class="schedule">([\s\S]*?)<div class="row"><div class="col-5"/i);
  const schedHtml = schedMatch ? schedMatch[1] : clean.slice(0, 2500);
  const dateMatch = schedHtml.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  const date = dateMatch ? dateMatch[1] : `${gameId.slice(0, 4)}-${gameId.slice(4, 6)}-${gameId.slice(6, 8)}`;

  const teamLinks = [...schedHtml.matchAll(/<a[^>]+href="\/mobile\/teamplayer\/?\?id=(\d+)"[^>]*>([^<]+)<\/a>[\s\S]*?<span class="blue">(\d+)<\/span>/gi)];
  if (teamLinks.length < 2) return null;
  const awayCn = txt(teamLinks[0][2]);
  const awayScore = Number(teamLinks[0][3]);
  const homeCn = txt(teamLinks[1][2]);
  const homeScore = Number(teamLinks[1][3]);
  const away = TEAM_ALIASES[awayCn] ?? null;
  const home = TEAM_ALIASES[homeCn] ?? null;
  if (!away || !home || !Number.isFinite(awayScore) || !Number.isFinite(homeScore)) return null;
  // 未开打全 0 比分跳过
  if (awayScore === 0 && homeScore === 0) return null;

  // 提取客队与主队两段表格（每段由 col-5 球员名表 + col-7 技术统计表组成）
  const sideBlocks = [...clean.matchAll(/<div class="col-5"[^>]*>([\s\S]*?)<\/div>\s*<div class="col-7"[^>]*>([\s\S]*?)<\/div>/gi)];
  if (sideBlocks.length < 2) return null;

  const parseSide = (nameTableHtml, statTableHtml, teamAbbr, oppAbbr, won, margin) => {
    const nameRows = [...nameTableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map(m => m[1])
      .filter(row => !/<th/i.test(row));
    const statRows = [...statTableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map(m => m[1])
      .filter(row => !/<th/i.test(row));

    const players = [];
    const count = Math.min(nameRows.length, statRows.length);
    for (let i = 0; i < count; i++) {
      const pMatch = nameRows[i].match(/players\/\?p=(\d+)"[^>]*>([^<]+)<\/a>/i);
      if (!pMatch) continue; // 跳过「总计」行
      const fnbaId = String(pMatch[1]);
      const shortNameCn = txt(pMatch[2]);
      const cells = [...statRows[i].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(c => txt(c[1]));
      if (cells.length < 16) continue;
      // 列顺序：0梦幻积分 1位置 2首发 3时间 4投篮 5三分 6罚球 7前板 8后板 9总板 10助攻 11抢断 12盖帽 13失误 14犯规 15得分
      const dreamPoints = num(cells[0]);
      const posRaw = cells[1];
      const starter = cells[2] === '是';
      const minutes = num(cells[3]);
      if (minutes <= 0 && !starter) continue;
      const rebounds = num(cells[9]);
      const assists = num(cells[10]);
      const steals = num(cells[11]);
      const blocks = num(cells[12]);
      const turnovers = num(cells[13]);
      const points = num(cells[15]);
      const bao5Points = Number(calcBao5Score({ points, rebounds, assists, steals, blocks, turnovers }).toFixed(1));
      players.push({
        fnbaId,
        shortNameCn,
        team: teamAbbr,
        opp: oppAbbr,
        starter,
        minutes,
        points,
        rebounds,
        assists,
        steals,
        blocks,
        turnovers,
        dreamPoints,
        bao5Points,
        won,
        margin,
      });
    }
    return players;
  };

  const marginFromHome = homeScore - awayScore;
  const awayPlayers = parseSide(sideBlocks[0][1], sideBlocks[0][2], away, home, awayScore > homeScore, awayScore - homeScore);
  const homePlayers = parseSide(sideBlocks[1][1], sideBlocks[1][2], home, away, homeScore > awayScore, marginFromHome);
  if (!awayPlayers.length || !homePlayers.length) return null;

  return {
    gameId: String(gameId),
    date,
    away,
    home,
    awayScore,
    homeScore,
    marginFromHome,
    awayStarters: awayPlayers.filter(p => p.starter).map(p => p.fnbaId),
    homeStarters: homePlayers.filter(p => p.starter).map(p => p.fnbaId),
    players: [...awayPlayers, ...homePlayers],
  };
}

/** 补抓缺失新秀的英文名（如 2026 届新秀弗拉格、哈珀等不在旧 en-names.json 中） */
async function ensureFnbaPlayerNames(fnbaIds, fnbaProfiles) {
  const missing = [...fnbaIds].filter(id => !fnbaProfiles[id]?.nameEn);
  if (!missing.length) return 0;
  let fetched = 0;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, missing.length) }, async () => {
    while (cursor < missing.length) {
      const id = missing[cursor++];
      try {
        const html = await fetchHtml(`/mobile/players/?p=${id}&id=1`);
        const span = html.match(/<span class="blue">([^<]+)<\/span>/i)?.[1]?.trim() ?? '';
        // 形如 "杰森-塔图姆 (Jayson Tatum)"
        const m = span.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
        if (m) {
          fnbaProfiles[id] = { playerId: id, nameCnSite: m[1].trim(), nameEn: m[2].trim() };
          fetched++;
        } else if (span) {
          fnbaProfiles[id] = { playerId: id, nameCnSite: span, nameEn: '' };
        }
        await sleep(DELAY_MS);
      } catch { /* ignore individual failure */ }
    }
  });
  await Promise.all(workers);
  return fetched;
}

/** 将 fnbaId 映射到 BAO5 官方球员 ID（优先同队英文名全等 -> 全局英文名全等 -> 同队中文姓氏匹配） */
export function mapFnbaToBao5(fnbaProfiles, bao5Roster = [], games = {}) {
  const byEn = new Map();
  const byTeamAndCn = new Map();
  for (const p of bao5Roster) {
    const id = String(p.id);
    const en = normEn(p.englishName ?? p.nameEn ?? '');
    if (en) {
      if (!byEn.has(en)) byEn.set(en, []);
      byEn.get(en).push(p);
    }
    const cn = normCn(p.name ?? p.nameCn ?? '');
    const team = String(p.team ?? '').toUpperCase();
    if (cn && team) {
      const key = `${team}|${cn}`;
      byTeamAndCn.set(key, p);
    }
  }

  // 统计每个 fnbaId 最近所在的 NBA 球队
  const recentTeamByFnba = new Map();
  for (const game of Object.values(games)) {
    for (const p of game.players ?? []) {
      recentTeamByFnba.set(String(p.fnbaId), p.team);
    }
  }

  const fnbaToBao5 = {};
  for (const [fnbaId, prof] of Object.entries(fnbaProfiles)) {
    const team = recentTeamByFnba.get(String(fnbaId)) ?? '';
    const en = normEn(prof?.nameEn ?? '');
    if (en && byEn.has(en)) {
      const candidates = byEn.get(en);
      const exactTeam = candidates.find(c => String(c.team ?? '').toUpperCase() === team);
      fnbaToBao5[fnbaId] = String((exactTeam ?? candidates[0]).id);
      continue;
    }
    const cnFull = normCn(prof?.nameCnSite ?? '');
    if (cnFull && team && byTeamAndCn.has(`${team}|${cnFull}`)) {
      fnbaToBao5[fnbaId] = String(byTeamAndCn.get(`${team}|${cnFull}`).id);
    }
  }
  return fnbaToBao5;
}

/**
 * 判断是否到达每周日刷新窗口（北京时间每周日 19:00，对应全部周日比赛结束后的晚间定时运行）。
 * 计算最近一个 <= now 的「北京时间周日 19:00」（即周日 11:00 UTC）：
 * 若 updatedAt 早于该锚点（或超过 7 天未更新），则触发本周增量抓取；否则跳过。
 */
export function weeklySundayRefreshDue(updatedAt, now = Date.now()) {
  const prev = Date.parse(updatedAt ?? '');
  if (!Number.isFinite(prev)) return true;
  if (now - prev >= 7 * 24 * 60 * 60 * 1000) return true;
  // 将 UTC 时间平移 +8 小时，用 UTC 方法直接读取北京时间的年/月/日/星期
  const bjt = new Date(now + 8 * 3600_000);
  const dow = bjt.getUTCDay(); // 0 = 周日, 1 = 周一 ... 6 = 周六
  // 本周（或今天）周日 19:00 BJT 对应的真实 UTC 毫秒时间戳
  const thisOrPrevSunday19Utc = Date.UTC(
    bjt.getUTCFullYear(),
    bjt.getUTCMonth(),
    bjt.getUTCDate() - dow,
    11, 0, 0,
  );
  // 若今天是周日但还没到 19:00 BJT，则最近一个已到达的锚点是上周日 19:00 BJT
  const latestAnchorMs = now >= thisOrPrevSunday19Utc
    ? thisOrPrevSunday19Utc
    : thisOrPrevSunday19Utc - 7 * 24 * 60 * 60 * 1000;
  return prev < latestAnchorMs;
}

export async function refreshAdvancedContext({ bao5Players = null, force = false, now = Date.now(), log = console.log } = {}) {
  const store = readJson(STORE_PATH, { season: '2026-27', updatedAt: null, games: {}, fnbaProfiles: {}, fnbaToBao5: {} });
  store.games ??= {};
  store.fnbaProfiles ??= {};

  if (!force && Object.keys(store.games).length >= 50 && !weeklySundayRefreshDue(store.updatedAt, now)) {
    return { skipped: true, games: Object.keys(store.games).length, updatedAt: store.updatedAt };
  }

  // 合并已有 en-names.json
  const baseEn = readJson(EN_NAMES_PATH, {});
  for (const [k, v] of Object.entries(baseEn)) {
    if (!store.fnbaProfiles[k] && v?.nameEn) store.fnbaProfiles[k] = v;
  }

  // 1. 读取当前赛程页拿到所有周链接与本赛季常规赛 scorebox IDs（2026-10-20 起）
  const indexHtml = await fetchHtml('/mobile/schedule/');
  const weekNums = [...new Set([...indexHtml.matchAll(/\/mobile\/schedule\/\?w=(\d+)/gi)].map(m => Number(m[1])))].filter(n => n >= 1 && n <= 30).sort((a, b) => a - b);
  // 每周日刷新一次：已有历史缓存时扫最近 3 周即可完整覆盖本周新增场次；首次冷启动扫全部周
  const weeksToScan = Object.keys(store.games).length >= 80 && !force ? weekNums.slice(-3) : weekNums;

  const gameIds = new Set([...indexHtml.matchAll(/\/mobile\/scorebox\/\?id=(\d+)/gi)].map(m => m[1]));
  for (const w of weeksToScan) {
    try {
      const wHtml = await fetchHtml(`/mobile/schedule/?w=${w}`);
      for (const m of wHtml.matchAll(/\/mobile\/scorebox\/\?id=(\d+)/gi)) gameIds.add(m[1]);
      await sleep(80);
    } catch (err) {
      log(`[fnba] 周赛程 w=${w} 读取失败：${err.message}`);
    }
  }

  // 只抓 2026-10-20 之后的常规赛（排除 10 月初季前赛）且尚未入库的场次
  const pending = [...gameIds]
    .filter(id => id >= '2026102000' && !store.games[id])
    .sort();

  let fetchedGames = 0;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, pending.length)) }, async () => {
    while (cursor < pending.length) {
      const gid = pending[cursor++];
      try {
        const html = await fetchHtml(`/mobile/scorebox/?id=${gid}`);
        const parsed = parseScoreboxHtml(gid, html);
        if (parsed && parsed.date >= '2026-10-20') {
          store.games[gid] = parsed;
          fetchedGames++;
        }
        await sleep(DELAY_MS);
      } catch { /* skip unfinished or transient games */ }
    }
  });
  await Promise.all(workers);

  // 2. 确保所有出场球员都有英文名映射
  const allFnbaIds = new Set();
  for (const g of Object.values(store.games)) {
    for (const p of g.players ?? []) allFnbaIds.add(String(p.fnbaId));
  }
  const fetchedProfiles = await ensureFnbaPlayerNames(allFnbaIds, store.fnbaProfiles);

  // 3. 构建 fnbaId -> bao5Id 映射（若未传入 bao5Players，则从 current-season-logs.json 读取名单）
  let roster = bao5Players;
  if (!Array.isArray(roster) || !roster.length) {
    const logsDoc = readJson(path.join(here, 'current-season-logs.json'), { players: {} });
    roster = Object.entries(logsDoc.players ?? {}).map(([id, p]) => ({
      id,
      name: p.nameCn,
      englishName: p.nameEn,
      team: p.team,
    }));
  }
  store.fnbaToBao5 = mapFnbaToBao5(store.fnbaProfiles, roster, store.games);
  store.updatedAt = new Date().toISOString();
  store.gameCount = Object.keys(store.games).length;
  store.mappedPlayerCount = Object.keys(store.fnbaToBao5).length;

  writeJsonAtomic(STORE_PATH, store);
  log(`[fnba] 高阶赛果与首发库：共 ${store.gameCount} 场常规赛（新增 ${fetchedGames} 场，补全球员英文名 ${fetchedProfiles} 人，已映射 BAO5 球员 ${store.mappedPlayerCount} 人）`);
  return { skipped: false, games: store.gameCount, fetchedGames, mappedPlayers: store.mappedPlayerCount, updatedAt: store.updatedAt };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  refreshAdvancedContext({ force: process.argv.includes('--force') }).catch(err => {
    console.error(`[fnba] 采集失败：${err.message}`);
    process.exitCode = 1;
  });
}
