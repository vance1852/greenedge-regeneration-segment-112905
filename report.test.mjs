import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readInput } from './input.mjs';
import { buildReport } from './report.mjs';
import { allocateRegen } from './lib/energy.mjs';
import { assessTrip, planRequests, applyReceipts } from './lib/validity.mjs';

async function withCopy(folder, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'route2-'));
  try {
    await cp(folder, dir, { recursive: true });
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('第二份合成资料可按目录读取并核对清单', async () => {
  const { source, records, manifest } = await readInput('fixtures/route2');
  assert.match(source.toString(), /crest/);
  assert.deepEqual(Object.keys(manifest).sort(), ['program.txt', 'receipts.json', 'records.json']);
  assert.deepEqual(records.routes.S, ['crest', 'tunnel', 'yard']);
});

test('第二份资料：旧 boot 帧被拒，返程边界映射正确', async () => {
  const { records } = await readInput('fixtures/route2');
  const allocation = allocateRegen(records);
  assert.equal(allocation.rejected.length, 1);
  assert.equal(allocation.rejected[0].key, 'S11|9|1');
  // S13 返程：tunnel 的入口在 20、出口在 12。
  const geom = allocation.trips.S13.geometry;
  assert.equal(geom.boundaries[1].lo, 12);
  assert.equal(geom.boundaries[2].lo, 20);
});

test('第二份资料：补传后只重算受影响行程，S10/S11 达到段级可比', async () => {
  const { records } = await readInput('fixtures/route2');
  const allocation = allocateRegen(records);
  const receipts = [
    { request: 'S11-crest-fine', trip: 'S11', channel: 'gate-fine', status: 'delivered', records: [{ segment: 'crest', exit: [10.2, 10.2], confirmed: true }] },
    { request: 'S12-net', trip: 'S12', channel: 'battery-net-repeat', status: 'delivered', records: [{ boot: 12, span: [2, 22], packNet: -29, aux: [1, 2] }] },
  ];
  const result = applyReceipts(records, allocation, receipts);
  assert.deepEqual(result.affected, ['S11', 'S12']);
  for (const id of result.reused) assert.equal(result.allocation.trips[id], allocation.trips[id]);
  assert.equal(assessTrip(result.records, 'S11', result.allocation).level, 'segment');
  assert.equal(assessTrip(result.records, 'S12', result.allocation).level, 'segment');
});

test('第二份资料：报告包含补传建议、回执重算和逐段证据链', async () => {
  const report = await buildReport('fixtures/route2');
  assert.equal(report.plan.feasible, true);
  assert.deepEqual(report.plan.best.pair, ['S10', 'S11']);
  assert.ok(report.plan.best.requests.length <= 1);
  assert.ok(report.receipts);
  assert.deepEqual(report.receipts.affected, ['S11', 'S12']);
  assert.equal(report.traces.S13.crest.verdict, 'total-only');
  assert.equal(report.traces.S10.crest.verdict, 'segment-exact');
  // 已签依据在回执重算后原样保留。
  assert.equal(report.signed[0].signed[0], 40);
});

test('清单未覆盖的 receipts.json 变更会被拒绝', async () => {
  await withCopy('fixtures/route2', async dir => {
    await writeFile(join(dir, 'receipts.json'), JSON.stringify([{ request: 'x', status: 'delivered' }], null, 2) + '\n');
    await assert.rejects(readInput(dir), /receipts.json/);
  });
});

test('第一份资料的报告给出电池净量补传建议', async () => {
  const report = await buildReport('fixtures');
  assert.equal(report.plan.feasible, true);
  assert.deepEqual(report.plan.best.pair, ['T0', 'T1']);
  assert.equal(report.plan.best.requests[0].channel, 'battery-net-repeat');
  assert.equal(report.plan.best.requests[0].trip, 'T0');
  // 旧帧没有出现在任何一趟的帧列表里，而是进入 rejected。
  assert.equal(report.rejected.length, 0);
  assert.equal(report.trips.T1.blockers.length, 0);
});
