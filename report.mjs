#!/usr/bin/env node
// 命令行入口：读取资料 -> 归段 -> 有效性/可比性 -> 补传请求 -> 回执重算。
//
//   node report.mjs [资料目录] [--pretty]
//
// 默认读取 fixtures；也可指定 fixtures/route2 等同样结构的目录。
// 只使用 Node.js 标准库。

import { resolve } from 'node:path';
import { readInput, readOptional } from './input.mjs';
import { allocateRegen, meterCheck, signedEvidence, traceSegment } from './lib/energy.mjs';
import { assessTrip, compareAll, planRequests, applyReceipts, CHANNEL_EFFECTS } from './lib/validity.mjs';

function round(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  return Math.round(value * 1e9) / 1e9;
}

function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));
  }
  return round(value);
}

export async function buildReport(folder = 'fixtures') {
  const { records } = await readInput(folder);
  const receipts = (await readOptional(folder, 'receipts.json')) ?? records.receipts ?? [];
  const hasReceipts = Boolean(receipts?.length);

  const allocation = allocateRegen(records);
  const meter = meterCheck(records, allocation);
  const signed = signedEvidence(records, allocation);
  const trips = {};
  for (const tripId of Object.keys(allocation.trips)) trips[tripId] = assessTrip(records, tripId, allocation);
  const comparisons = compareAll(records, { allocation });
  const plan = planRequests(records, { allocation, receipts, level: 'segment' });

  // 回执若已在资料内（同一份 receipts），重算后与原始核定并列，并只动受影响行程。
  const recheck = hasReceipts ? applyReceipts(records, allocation, receipts) : null;

  const report = {
    source: folder,
    routes: allocation.routes,
    rejected: allocation.rejected,
    duplicates: allocation.duplicates,
    trips,
    meter,
    signed,
    comparisons: comparisons.map(c => ({
      pair: c.pair,
      ok: c.ok,
      level: c.level,
      reached: c.reached,
      reason: c.reason,
      segments: c.segments,
      a: c.a,
      b: c.b,
    })),
    plan,
    receipts: recheck ? {
      affected: recheck.affected,
      reused: recheck.reused,
      applied: recheck.applied,
      skipped: recheck.skipped,
      trips: Object.fromEntries(recheck.affected.map(id => [id, assessTrip(recheck.records, id, recheck.allocation)])),
      comparisons: compareAll(recheck.records, { allocation: recheck.allocation }).map(c => ({
        pair: c.pair, ok: c.ok, level: c.level, reached: c.reached, reason: c.reason,
      })),
      allocation: Object.fromEntries(recheck.affected.map(id => [id, {
        segments: recheck.allocation.trips[id].segments,
        totals: recheck.allocation.trips[id].totals,
      }])),
    } : null,
  };

  // 从节能结果反查：每趟每段实际回收的证据链。
  const traces = {};
  const usedAllocation = recheck?.allocation ?? allocation;
  const usedRecords = recheck?.records ?? records;
  for (const [tripId, block] of Object.entries(usedAllocation.trips)) {
    traces[tripId] = Object.fromEntries(Object.keys(block.segments).map(name => {
      const t = traceSegment(usedRecords, usedAllocation, tripId, name);
      return [name, { verdict: t.verdict, derived: t.derived, explanation: t.explanation }];
    }));
  }
  report.traces = traces;

  return clean(report);
}

if (import.meta.url === `file://${resolve(process.argv[1] ?? '')}`) {
  const args = process.argv.slice(2);
  const pretty = args.includes('--pretty');
  const folder = args.find(a => !a.startsWith('--')) ?? 'fixtures';
  const report = await buildReport(folder);
  console.log(JSON.stringify(report, null, pretty ? 2 : 0));
  if (pretty) {
    const best = report.plan.best;
    if (best) {
      console.error(`\n建议请求 ${best.requests.length} 条补传，使 ${best.pair.join(' 与 ')} 达到 ${best.level} 级证据:`);
      for (const r of best.requests) {
        console.error(`  - ${r.trip} / ${r.channel}: ${CHANNEL_EFFECTS[r.channel]?.description ?? r.channel}；字段 ${r.fields.join(', ')}`);
      }
    } else {
      console.error('\n现有渠道内无法形成可比对。');
    }
    if (report.receipts) console.error(`\n回执重算行程：${report.receipts.affected.join(', ') || '无'}；复用：${report.receipts.reused.join(', ') || '无'}`);
  }
}
