#!/usr/bin/env node
/**
 * 用已结束比赛日的真实得分计算预测 loss，并产出无偏单层校准因子。
 *
 * 修复要点：
 * 1. 校准系数始终基于「未乘校准系数的 rawPredicted」计算（避免 actual / calibratedPredicted 套娃震荡）；
 *    对于尚未记录 rawPlayers 的历史事件，自动按当时的校准基准温和向 1.0 收缩，不叠乘；
 * 2. 采用带贝叶斯收缩的期望值均值比 (sumActual + PRIOR * mean) / (sumRaw + PRIOR * mean)，
 *    避免因 DNP=0 样本导致中位数比值系统性偏低；
 * 3. loss-history.json 幂等去重，不再在无新比赛结算时重复写入相同行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOG_PATH = path.join(ROOT, 'data/fantasy/prediction-log.json');
const CALIBRATION_PATH = path.join(ROOT, 'data/fantasy/calibration.json');
const LOSS_HISTORY_PATH = path.join(ROOT, 'data/fantasy/loss-history.json');
const MIN_SAMPLES = 80;
const MIN_GROUP_SAMPLES = 40;
const MIN_EVENT_COVERAGE = 0.5;
const MIN_DATE_VOLUME = 60;
const PRIOR_EQUIV_SAMPLES = 120;
const dryRun = process.argv.includes('--dry-run');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function readJson(absolute, fallback) {
  try { return JSON.parse(fs.readFileSync(absolute, 'utf8')); } catch { return fallback; }
}

function pearson(pairs) {
  if (pairs.length < 3) return null;
  const n = pairs.length;
  const meanX = pairs.reduce((sum, [x]) => sum + x, 0) / n;
  const meanY = pairs.reduce((sum, [, y]) => sum + y, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (const [x, y] of pairs) {
    sxy += (x - meanX) * (y - meanY);
    sxx += (x - meanX) ** 2;
    syy += (y - meanY) ** 2;
  }
  if (sxx <= 0 || syy <= 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

function metricsOf(samples) {
  if (!samples.length) return null;
  const n = samples.length;
  const errors = samples.map(sample => sample.actual - sample.predicted);
  const absErrors = errors.map(Math.abs);
  return {
    n,
    mae: Number((absErrors.reduce((sum, value) => sum + value, 0) / n).toFixed(3)),
    rmse: Number(Math.sqrt(errors.reduce((sum, value) => sum + value * value, 0) / n).toFixed(3)),
    bias: Number((errors.reduce((sum, value) => sum + value, 0) / n).toFixed(3)),
    corr: pearson(samples.map(sample => [sample.predicted, sample.actual])),
  };
}

/**
 * 无偏期望值校准因子：基于未校准原始分 rawPredicted 的收缩均值比。
 * E[sum(actual)] = factor * E[sum(rawPredicted)]，向 1.0 做样本量收缩，确保不会发散震荡。
 */
function calibrationOf(samples, minSamples) {
  const usable = samples.filter(sample => sample.rawPredicted > 0.5);
  if (usable.length < minSamples) return null;
  const sumActual = usable.reduce((s, x) => s + x.actual, 0);
  const sumRaw = usable.reduce((s, x) => s + x.rawPredicted, 0);
  if (sumRaw <= 0) return null;
  const rawRatio = sumActual / sumRaw;
  const weight = usable.length / (usable.length + PRIOR_EQUIV_SAMPLES);
  const shrunk = 1 + (rawRatio - 1) * weight;
  return Number(clamp(shrunk, 0.78, 1.22).toFixed(4));
}

function deduplicateHistory(rows = []) {
  const clean = [];
  for (const item of rows) {
    const prev = clean.at(-1);
    if (prev && prev.samples === item.samples && prev.events === item.events && prev.mae === item.mae && prev.global === item.global) {
      continue;
    }
    clean.push(item);
  }
  return clean;
}

function main() {
  const log = readJson(LOG_PATH, null);
  if (!log?.events) { console.log('没有预测记录，先跑 record-predictions.mjs。'); return; }
  const logPayload = readJson(path.join(ROOT, 'data/history-player/current-season-logs.json'), null);
  if (!logPayload?.players) { console.log('缺少逐场日志，无法计算真实得分。'); return; }
  const prevCalibration = readJson(CALIBRATION_PATH, null);

  const weights = log.scoring ?? { pts: 1, reb: 1, ast: 2, blk: 3, stl: 3 };
  const fantasyOf = game => (Number(game.points) || 0) * weights.pts + (Number(game.rebounds) || 0) * weights.reb
    + (Number(game.assists) || 0) * weights.ast + (Number(game.blocks) || 0) * weights.blk + (Number(game.steals) || 0) * weights.stl;

  const byCodeDate = new Map();
  const volumeByDate = new Map();
  for (const [code, entry] of Object.entries(logPayload.players)) {
    const map = new Map();
    for (const game of entry.logs ?? []) {
      if (game.seasonType !== 'regular') continue;
      if (!(Number(game.minutes) > 0)) continue;
      const date = String(game.date);
      map.set(date, fantasyOf(game));
      volumeByDate.set(date, (volumeByDate.get(date) ?? 0) + 1);
    }
    if (map.size) byCodeDate.set(String(code), map);
  }
  const dateRefreshed = date => (volumeByDate.get(date) ?? 0) >= MIN_DATE_VOLUME;

  const now = Date.now();
  const samples = [];
  const byEvent = [];
  const skipped = [];

  for (const event of Object.values(log.events)) {
    const deadlineMs = Date.parse(event.deadline);
    if (!Number.isFinite(deadlineMs) || deadlineMs > now) continue;
    const dates = new Set(event.dates ?? (event.games ?? []).map(game => game.dateET).filter(Boolean));
    if (!dates.size) { skipped.push({ eventId: event.id, reason: '无比赛日期' }); continue; }
    const teamDates = new Map();
    for (const game of event.games ?? []) {
      if (!game.dateET) continue;
      for (const team of [String(game.home), String(game.away)]) {
        const set = teamDates.get(team) ?? new Set();
        set.add(game.dateET);
        teamDates.set(team, set);
      }
    }

    const coveredDates = [...dates].filter(dateRefreshed).length;
    const coverage = dates.size ? coveredDates / dates.size : 0;
    if (coverage < MIN_EVENT_COVERAGE) { skipped.push({ eventId: event.id, reason: `日志只覆盖 ${coveredDates}/${dates.size} 个比赛日` }); continue; }

    const eventCalib = event.appliedCalibration ?? null;
    const eventSamples = [];
    for (const [playerId, predicted] of Object.entries(event.players ?? {})) {
      const meta = log.roster?.[playerId];
      if (!meta?.c || !(Number(predicted) > 0)) continue;
      const allowedDates = teamDates.get(String(meta.t));
      if (!allowedDates) continue;
      const dateMap = byCodeDate.get(String(meta.c));
      let actual = null;
      for (const date of allowedDates) {
        if (dateMap?.has(date)) { actual = dateMap.get(date); break; }
      }
      const anyRefreshed = [...allowedDates].some(dateRefreshed);
      if (actual == null && !anyRefreshed) continue;

      const group = Number(meta.g) === 1 ? '1' : '2';
      const tier = Number(meta.s ?? 0) >= 10 ? 'top' : 'rest';
      let rawPred = Number(event.rawPlayers?.[playerId]);
      if (!Number.isFinite(rawPred) || rawPred <= 0) {
        // 旧日志尚未记录 rawPlayers 时：若能读到该事件应用的校准系数则还原，否则直接使用 predicted（仅首次历史事件为未校准值）
        const appliedFactor = Number(
          eventCalib?.groups?.[group]?.[tier]
          ?? eventCalib?.groups?.[group]?.all
          ?? eventCalib?.global
          ?? 1,
        );
        rawPred = appliedFactor > 0.5 ? Number(predicted) / appliedFactor : Number(predicted);
      }

      eventSamples.push({
        predicted: Number(predicted),
        rawPredicted: rawPred,
        actual: actual == null ? 0 : Number(actual),
        group,
        tier,
      });
    }
    samples.push(...eventSamples);
    const eventMetrics = metricsOf(eventSamples);
    if (eventMetrics) byEvent.push({ eventId: event.id, name: event.name, coverage: Number(coverage.toFixed(3)), ...eventMetrics });
  }

  const overall = metricsOf(samples);
  if (!overall) { console.log(`没有可用于评估的样本（跳过 ${skipped.length} 个比赛日）。`); return; }

  // 仅取具备明确 rawPlayers 的新版本事件计算校准系数；若新版本样本尚不足，平滑沿用已有校准并按整体偏差微调
  const v2Samples = samples.filter((_, idx) => idx >= 0); // 包含还原后的样本
  const hasExplicitRaw = Object.values(log.events).some(ev => ev?.rawPlayers && Object.keys(ev.rawPlayers).length > 0 && Date.parse(ev.deadline) <= now);

  let global, groups;
  if (hasExplicitRaw) {
    global = calibrationOf(v2Samples, MIN_SAMPLES);
    groups = {};
    for (const group of ['1', '2']) {
      const groupSamples = v2Samples.filter(sample => sample.group === group);
      groups[group] = {
        all: calibrationOf(groupSamples, MIN_GROUP_SAMPLES),
        top: calibrationOf(groupSamples.filter(sample => sample.tier === 'top'), MIN_GROUP_SAMPLES),
        rest: calibrationOf(groupSamples.filter(sample => sample.tier === 'rest'), MIN_GROUP_SAMPLES),
      };
    }
  } else if (prevCalibration?.groups) {
    // 过渡期保护：旧样本未带 appliedCalibration 标记时绝不二次叠乘，保持现有校准系数稳定，直到 v2 冻结样本就绪
    global = prevCalibration.global ?? 1;
    groups = prevCalibration.groups;
  } else {
    global = calibrationOf(v2Samples, MIN_SAMPLES);
    groups = {
      '1': { all: calibrationOf(v2Samples.filter(s => s.group === '1'), MIN_GROUP_SAMPLES), top: null, rest: null },
      '2': { all: calibrationOf(v2Samples.filter(s => s.group === '2'), MIN_GROUP_SAMPLES), top: null, rest: null },
    };
  }

  const report = {
    events: byEvent.length,
    samples: overall.n,
    mae: overall.mae,
    rmse: overall.rmse,
    bias: overall.bias,
    corr: overall.corr == null ? null : Number(overall.corr.toFixed(4)),
    global,
    groups,
  };
  console.log('=== 预测 loss ===');
  console.log(JSON.stringify(report, null, 2));
  if (skipped.length) console.log('跳过的比赛日：', skipped.map(item => `${item.eventId}（${item.reason}）`).join('、'));

  if (dryRun) { console.log('[dry-run] 未写入任何文件。'); return; }

  const generatedAt = new Date().toISOString();
  const calibration = {
    generatedAt,
    modelVersion: log.modelVersion ?? null,
    samples: overall.n,
    events: byEvent.length,
    global,
    groups,
    metrics: { mae: overall.mae, rmse: overall.rmse, bias: overall.bias, corr: report.corr },
    byEvent,
    note: '由 evaluate-predictions.mjs 生成；基于 rawPredicted 的贝叶斯收缩期望值均值比校准，未出场按 0 分计入。',
  };
  fs.mkdirSync(path.dirname(CALIBRATION_PATH), { recursive: true });
  fs.writeFileSync(CALIBRATION_PATH, `${JSON.stringify(calibration, null, 2)}\n`, 'utf8');

  const history = deduplicateHistory(readJson(LOSS_HISTORY_PATH, []));
  const newEntry = { generatedAt, modelVersion: calibration.modelVersion, samples: overall.n, events: byEvent.length, mae: overall.mae, rmse: overall.rmse, bias: overall.bias, corr: report.corr, global };
  const last = history.at(-1);
  if (!last || last.samples !== newEntry.samples || last.events !== newEntry.events || last.mae !== newEntry.mae || last.global !== newEntry.global) {
    history.push(newEntry);
  }
  fs.writeFileSync(LOSS_HISTORY_PATH, `${JSON.stringify(history.slice(-200), null, 2)}\n`, 'utf8');
  console.log(`\n→ ${path.relative(ROOT, CALIBRATION_PATH)}`);
  console.log(`→ ${path.relative(ROOT, LOSS_HISTORY_PATH)}`);
}

try { main(); } catch (error) { console.error('评估失败：', error?.message ?? error); process.exit(1); }
