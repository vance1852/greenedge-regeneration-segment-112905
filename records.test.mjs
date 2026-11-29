import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("跨段回收帧与同号旧帧同时存在。", async () => {
  const { records } = await readInput();
  assert.equal(records.power[0].seq,records.power[1].seq);
  assert.notEqual(records.power[0].boot,records.power[1].boot);
  assert.ok(records.power[0].span[0]<records.gates[0].exit[0] && records.power[0].span[1]>records.gates[0].exit[1]);
});
