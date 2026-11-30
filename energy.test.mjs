import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readInput } from './input.mjs';
import {
  allocateRegen, allocateFrame, frameEnergy, frameStaleness, frameKey,
  routeOrder, isReversed, meterCheck, signedEvidence, traceSegment,
} from './lib/energy.mjs';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

function fixture() {
  return {
    trips: [
      { id: 'A', boot: 1, route: 'R', direction: 'out', load: 'full', setup: 'v1' },
      { id: 'B', boot: 2, route: 'R', direction: 'out', load: 'full', setup: 'v1' },
      { id: 'C', boot: 3, route: 'R', direction: 'back', load: 'full', setup: 'v1' },
    ],
    power: [],
    gates: [],
    meter: [],
  };
}

test('能量符号：负功率是回收，跨度按左闭右开', () => {
  close(frameEnergy({ span: [2, 6], power: -3 }), 12);
  close(frameEnergy({ span: [2, 6], power: 3 }), -12);
  assert.throws(() => frameEnergy({ span: [2, 2], power: -1 }), /跨度无效/);
  assert.throws(() => frameEnergy({ span: [4, 2], power: -1 }), /跨度无效/);
});

test('换电后的旧 boot 帧被拒绝，seq 只在 boot 内唯一', () => {
  const trips = new Map([['B', { id: 'B', boot: 2 }]]);
  assert.equal(frameStaleness({ trip: 'B', boot: 2, seq: 3 }, trips).stale, false);
  const stale = frameStaleness({ trip: 'B', boot: 1, seq: 3 }, trips);
  assert.equal(stale.stale, true);
  assert.match(stale.reason, /boot 不符/);
  assert.equal(frameStaleness({ trip: 'Z', boot: 1, seq: 1 }, trips).stale, true);

  const records = fixture();
  records.power.push(
    { trip: 'B', boot: 1, seq: 3, span: [2, 6], power: -6 },
    { trip: 'B', boot: 2, seq: 3, span: [2, 6], power: -4 },
  );
  const result = allocateRegen(records);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].kind, 'stale');
  assert.equal(result.trips.B.frames.length, 1);
  close(result.trips.B.frames[0].energy, 16);
});

test('同一 boot/seq 的重复帧去重，内容不同则拒绝', () => {
  const records = fixture();
  records.power.push(
    { trip: 'B', boot: 2, seq: 1, span: [2, 6], power: -4 },
    { trip: 'B', boot: 2, seq: 1, span: [2, 6], power: -4 },
  );
  let result = allocateRegen(records);
  assert.equal(result.trips.B.frames.length, 1);
  assert.equal(result.duplicates.length, 1);

  records.power.push({ trip: 'B', boot: 2, seq: 2, span: [2, 6], power: -4 });
  records.power.push({ trip: 'B', boot: 2, seq: 2, span: [2, 6], power: -5 });
  result = allocateRegen(records);
  assert.ok(result.rejected.some(r => r.kind === 'conflict'));
});

test('单帧横跨已确认进入边界：按里程比例归段，总和守恒', () => {
  const records = fixture();
  records.gates.push(
    { trip: 'B', segment: 'ramp', exit: [5, 5] },
    { trip: 'B', segment: 'bend', entry: [5, 5] },
  );
  records.power.push({ trip: 'B', boot: 2, seq: 1, span: [2, 8], power: -3 });
  const block = allocateRegen(records).trips.B;
  close(block.segments.ramp.regen.attributed, 9);
  close(block.segments.bend.regen.attributed, 9);
  const frame = block.frames[0];
  close(Object.values(frame.segments).reduce((s, e) => s + e, 0) + frame.contested.reduce((s, c) => s + c.energy, 0) + frame.unresolved.reduce((s, u) => s + u.energy, 0), frame.energy);
  close(frame.unbalance, 0);
});

test('未经确认的区间边界：跨边界的量不能唯一分配，给出上下限', () => {
  const records = fixture();
  records.gates.push(
    { trip: 'B', segment: 'ramp', exit: [4, 6] },
    { trip: 'B', segment: 'bend', entry: [4, 6] },
  );
  records.power.push({ trip: 'B', boot: 2, seq: 1, span: [2, 8], power: -3 });
  const block = allocateRegen(records).trips.B;
  const frame = block.frames[0];
  assert.equal(frame.contested.length, 1);
  close(frame.contested[0].energy, 6); // 跨度 2/6 * 18
  close(frame.contested[0].at[0], 4);
  close(frame.contested[0].at[1], 6);
  assert.deepEqual(frame.contested[0].candidates, ['ramp', 'bend']);
  // 每段：确定 6 + 整段不可分配 6。
  close(block.segments.ramp.regen.min, 6);
  close(block.segments.ramp.regen.max, 12);
  close(block.segments.bend.regen.min, 6);
  close(block.segments.bend.regen.max, 12);
  assert.equal(block.segments.ramp.status, 'bounded');
  // 两段上限之和可以超过总回收，因为同一份能量可能落在任一段。
  assert.ok(block.segments.ramp.regen.max + block.segments.bend.regen.max > block.totals.regen);
});

test('路侧区间互相矛盾时标为 contested 并保留包络', () => {
  const records = fixture();
  records.gates.push(
    { trip: 'B', segment: 'ramp', exit: [4, 4] },
    { trip: 'B', segment: 'bend', entry: [6, 6] },
  );
  records.power.push({ trip: 'B', boot: 2, seq: 1, span: [4, 6], power: -3 });
  const block = allocateRegen(records).trips.B;
  assert.equal(block.frames[0].contested.length, 1);
  assert.equal(block.frames[0].contested[0].conflict, true);
  assert.deepEqual(block.frames[0].contested[0].at, [4, 6]);
});

test('边界观测在趟与趟之间不串用；跨趟冲突不是错误', () => {
  const records = fixture();
  records.gates.push(
    { trip: 'A', segment: 'ramp', exit: [5, 5] },
    { trip: 'A', segment: 'bend', entry: [5, 5] },
    { trip: 'B', segment: 'ramp', exit: [7, 7] },
    { trip: 'B', segment: 'bend', entry: [7, 7] },
  );
  records.power.push(
    { trip: 'A', boot: 1, seq: 1, span: [2, 8], power: -3 },
    { trip: 'B', boot: 2, seq: 1, span: [2, 8], power: -3 },
  );
  const result = allocateRegen(records);
  close(result.trips.A.segments.ramp.regen.attributed, 9);
  close(result.trips.B.segments.ramp.regen.attributed, 15);
});

test('路线顺序优先取显式 routes，否则由 exit→entry 邻接推断', () => {
  const records = fixture();
  records.gates.push(
    { trip: 'A', segment: 'ramp', exit: [5, 5] },
    { trip: 'A', segment: 'bend', entry: [5, 5] },
    { trip: 'A', segment: 'bend', exit: [9, 9] },
    { trip: 'A', segment: 'dock', entry: [9, 9] },
  );
  assert.deepEqual(routeOrder(records, 'R'), ['ramp', 'bend', 'dock']);
  records.routes = { R: ['dock', 'bend', 'ramp'] };
  assert.deepEqual(routeOrder(records, 'R'), ['dock', 'bend', 'ramp']);
});

test('返程的 entry/exit 对应到路线里程的正确一侧', () => {
  const records = fixture();
  records.gates.push(
    // 返程先遇到 yard 的高里程端
    { trip: 'C', segment: 'yard', exit: [9, 9] },
    { trip: 'C', segment: 'bend', entry: [9, 9] },
    { trip: 'C', segment: 'bend', exit: [5, 5] },
    { trip: 'C', segment: 'ramp', entry: [5, 5] },
  );
  records.routes = { R: ['ramp', 'bend', 'yard'] };
  assert.equal(isReversed(records.trips[2]), true);
  const geometry = allocateRegen(records).trips.C.geometry;
  // 边界 1（ramp|bend）在 5，边界 2（bend|yard）在 9。
  assert.equal(geometry.boundaries[1].lo, 5);
  assert.equal(geometry.boundaries[2].lo, 9);
});

test('净电量只约束总量，不拆到段；不一致会被标出', () => {
  const records = fixture();
  records.gates.push(
    { trip: 'B', segment: 'ramp', exit: [5, 5] },
    { trip: 'B', segment: 'bend', entry: [5, 5] },
  );
  records.power.push({ trip: 'B', boot: 2, seq: 1, span: [2, 8], power: -3 });
  records.meter.push({ trip: 'B', boot: 2, span: [2, 8], packNet: -16, aux: [1, 1] });
  const checks = meterCheck(records);
  assert.equal(checks[0].scope, 'total-only');
  assert.equal(checks[0].framesNet, -18);
  assert.deepEqual(checks[0].predicted, [-17, -17]);
  assert.equal(checks[0].status, 'inconsistent');

  records.meter[0].packNet = -17;
  assert.equal(meterCheck(records)[0].status, 'consistent');
});

test('已签试验保留原依据，并与推算并列', async () => {
  const { records } = await readInput();
  const allocation = allocateRegen(records);
  const evidence = signedEvidence(records, allocation);
  assert.equal(evidence.length, 1);
  assert.deepEqual(evidence[0].signed, [3, 3]);
  assert.equal(evidence[0].basis, '当时签署的依据');
  assert.equal(evidence[0].derived.status, 'exact');
  assert.equal(evidence[0].relation, 'disagrees');
  // 原记录未被改动。
  assert.deepEqual(JSON.parse(await readFile('fixtures/records.json', 'utf8')).signed, records.signed);
});

test('从节能结果反查：段级证据与总量证据可区分', async () => {
  const { records } = await readInput('fixtures/route2');
  const allocation = allocateRegen(records);
  const ramp = traceSegment(records, allocation, 'S10', 'crest');
  assert.equal(ramp.verdict, 'segment-exact');
  assert.equal(ramp.meter.role, '总量证据，不能定位到路段');
  assert.ok(ramp.frames.length > 0);

  const none = traceSegment(records, allocation, 'S13', 'crest');
  assert.equal(none.verdict, 'total-only');
  assert.equal(none.derived, null);
  assert.throws(() => traceSegment(records, allocation, 'S13', 'nope'), /没有路段/);
});

test('合成资料中的跨段帧按已确认边界归段', async () => {
  const { records } = await readInput();
  const block = allocateRegen(records).trips.T1;
  assert.ok(block.frames[0].span[0] < 11 && block.frames[0].span[1] > 11);
  assert.equal(block.segments.ramp.status, 'exact');
});
