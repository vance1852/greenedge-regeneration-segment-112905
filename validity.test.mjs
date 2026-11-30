import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';
import { allocateRegen } from './lib/energy.mjs';
import {
  comparable, assessTrip, compare, compareAll, planRequests, applyReceipts, CHANNEL_EFFECTS,
} from './lib/validity.mjs';

function records() {
  return {
    trips: [
      { id: 'A', boot: 1, route: 'R', direction: 'out', load: 'full', setup: 'v1' },
      { id: 'B', boot: 2, route: 'R', direction: 'out', load: 'full', setup: 'v1' },
      { id: 'C', boot: 3, route: 'R', direction: 'back', load: 'empty', setup: 'v1' },
      { id: 'D', boot: 4, route: 'R', direction: 'out', load: 'full', setup: 'v2' },
    ],
    gates: [],
    power: [],
    meter: [],
    requests: { max: 2, choices: ['gate-fine', 'battery-net-repeat', 'power-retransmit'] },
  };
}

function goodTrip(records, id, boot, { exact = true, meter = true, span = [2, 8] } = {}) {
  const boundary = exact ? [5, 5] : [4, 6];
  records.gates.push(
    { trip: id, segment: 'ramp', exit: boundary },
    { trip: id, segment: 'bend', entry: boundary },
  );
  records.power.push({ trip: id, boot, seq: 1, span, power: -3 });
  if (meter) records.meter.push({ trip: id, boot, span, packNet: -18, aux: [0, 0] });
}

test('只有同路线、同方向、同载荷、同设备才可比较', () => {
  const r = { trips: records().trips };
  assert.equal(comparable(r.trips[0], r.trips[1]).ok, true);
  const emptyDown = comparable(r.trips[0], r.trips[2]);
  assert.equal(emptyDown.ok, false);
  assert.ok(emptyDown.reasons.some(x => x.includes('方向')));
  assert.ok(emptyDown.reasons.some(x => x.includes('载荷')));
  const setup = comparable(r.trips[0], r.trips[3]);
  assert.equal(setup.ok, false);
  assert.ok(setup.reasons.some(x => x.includes('设备配置')));
});

test('空车下坡不能抵载货上坡：不同配置不进入同一比较', () => {
  const r = {
    trips: [
      { id: 'A', boot: 1, route: 'R', direction: 'out', load: 'full', setup: 'v1' },
      { id: 'C', boot: 3, route: 'R', direction: 'out', load: 'empty', setup: 'v1' },
    ],
    gates: [], power: [], meter: [],
  };
  goodTrip(r, 'A', 1);
  goodTrip(r, 'C', 3);
  const pairs = compareAll(r);
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0].pair, ['A', 'C']);
  assert.equal(pairs[0].ok, false);
  assert.match(pairs[0].reason, /载荷/);
  assert.equal(planRequests(r).feasible, false); // 补传也救不回不同配置
});

test('段级比较需要两侧都有净量和精确边界', () => {
  const r = records();
  r.trips.splice(2); // 只看 A 与 B
  goodTrip(r, 'A', 1);
  goodTrip(r, 'B', 2, { meter: false });
  const allocation = allocateRegen(r);
  const a = assessTrip(r, 'A', allocation);
  const b = assessTrip(r, 'B', allocation);
  assert.equal(a.level, 'segment');
  assert.equal(b.level, 'none');
  assert.ok(b.blockers.some(x => x.code === 'total-missing'));

  const c = compare(r, 'A', 'B', { allocation });
  assert.equal(c.ok, false);
  assert.equal(c.reached, 'none'); // 配对级别取两侧较低者

  // B 改为有净量但边界不确定：只能到总量级
  r.gates.find(g => g.trip === 'B' && g.segment === 'ramp').exit = [4, 6];
  r.gates.find(g => g.trip === 'B' && g.segment === 'bend').entry = [4, 6];
  r.meter.push({ trip: 'B', boot: 2, span: [2, 8], packNet: -18, aux: [0, 0] });
  const allocation2 = allocateRegen(r);
  const b2 = assessTrip(r, 'B', allocation2);
  assert.equal(assessTrip(r, 'A', allocation2).level, 'segment');
  assert.equal(b2.level, 'total');
  assert.ok(b2.blockers.some(x => x.code === 'boundary-contested'));
});

test('补传规划给出最少请求；已有回执的缺口不重复请求', () => {
  const r = records();
  goodTrip(r, 'A', 1);
  goodTrip(r, 'B', 2, { meter: false });
  const allocation = allocateRegen(r);
  const plan = planRequests(r, { allocation });
  assert.equal(plan.feasible, true);
  assert.deepEqual(plan.best.pair, ['A', 'B']);
  assert.equal(plan.best.requests.length, 1);
  assert.equal(plan.best.requests[0].trip, 'B');
  assert.equal(plan.best.requests[0].channel, 'battery-net-repeat');
  assert.deepEqual(plan.best.requests[0].fields, CHANNEL_EFFECTS['battery-net-repeat'].fields);
  assert.equal(plan.best.level, 'segment');

  // 回执覆盖同一行程 + 渠道 + 路段后，不再请求该缺口。
  const receipts = [{ request: 'x', trip: 'B', channel: 'battery-net-repeat', status: 'delivered', records: [{ boot: 2, packNet: -18 }] }];
  const withReceipt = planRequests(r, { allocation, receipts });
  assert.equal(withReceipt.best.requests.length, 0);
});

test('max 很小时仍能找到可行对；没有可行对时说明原因', () => {
  const r = records();
  goodTrip(r, 'A', 1);
  goodTrip(r, 'B', 2, { meter: false, exact: false });
  const allocation = allocateRegen(r);
  const plan = planRequests(r, { allocation, max: 1 });
  assert.equal(plan.feasible, false);
  assert.match(plan.best === null ? plan.note : '', /无法形成可比对/);
  const wider = planRequests(r, { allocation, max: 2 });
  assert.equal(wider.feasible, true);
  assert.equal(wider.best.requests.length, 2);
});

test('回执只重算受影响行程，其余沿用原核定', () => {
  const r = records();
  goodTrip(r, 'A', 1);
  goodTrip(r, 'B', 2, { exact: false });
  const allocation = allocateRegen(r);
  const receipts = [{
    request: 'B-fine', trip: 'B', channel: 'gate-fine', status: 'delivered',
    records: [{ segment: 'ramp', exit: [5, 5], confirmed: true }],
  }];
  const result = applyReceipts(r, allocation, receipts);
  assert.deepEqual(result.affected, ['B']);
  assert.ok(result.reused.includes('A'));
  assert.equal(result.allocation.trips.A, allocation.trips.A); // 同一对象：没有重算
  assert.equal(result.allocation.trips.B.segments.ramp.status, 'exact');
  assert.equal(assessTrip(result.records, 'B', result.allocation).level, 'segment');
});

test('回执状态不是 delivered/accepted 时不应用', () => {
  const r = records();
  goodTrip(r, 'A', 1);
  goodTrip(r, 'B', 2, { meter: false });
  const allocation = allocateRegen(r);
  const receipts = [{ request: 'B-net', trip: 'B', channel: 'battery-net-repeat', status: 'pending', records: [{ packNet: -18 }] }];
  const result = applyReceipts(r, allocation, receipts);
  assert.deepEqual(result.affected, []);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /状态/);
});

test('真实补传回执只对相关行程重新核定，且不覆盖已签依据', async () => {
  const { records } = await readInput('fixtures/route2');
  const allocation = allocateRegen(records);
  const receipts = [{ request: 'S11-crest-fine', trip: 'S11', channel: 'gate-fine', status: 'delivered', records: [{ segment: 'crest', exit: [10.2, 10.2], confirmed: true }] }];
  const result = applyReceipts(records, allocation, receipts);
  assert.deepEqual(result.affected, ['S11']);
  assert.deepEqual(result.reused.sort(), ['S10', 'S12', 'S13', 'S14']);
  assert.equal(result.allocation.trips.S11.segments.crest.status, 'exact');
  assert.equal(result.allocation.trips.S10, allocation.trips.S10);
  assert.deepEqual(result.records.signed, records.signed);
});
