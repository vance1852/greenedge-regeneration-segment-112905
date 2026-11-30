import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import {
  createLineDecoder, decodeConnection, decodeBytewise, collectConnection,
  sessionKey, mergeWireRecords,
} from './lib/wire.mjs';
import { readInput } from './input.mjs';
import { allocateRegen } from './lib/energy.mjs';

async function wireSessions() {
  return JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
}

test('重连时能够原样取得两个合成报文流', async () => {
  const sessions = await wireSessions();
  let index = 0;
  const relay = createServer(socket => {
    const chunks = sessions[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    for (const chunks of sessions) {
      const observed = [];
      const client = connect({ host: '127.0.0.1', port });
      for await (const buffer of client) observed.push(buffer);
      assert.equal(Buffer.concat(observed).toString('hex'), chunks.join(''));
    }
    assert.equal(index, sessions.length);
  } finally {
    relay.close();
    await once(relay, 'close');
  }
});

test('通过回环连接取回的分片可解码为同样的记录', async () => {
  const sessions = await wireSessions();
  let index = 0;
  const relay = createServer(socket => {
    for (const chunk of sessions[index++]) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    const connections = [];
    for (let i = 0; i < sessions.length; i++) connections.push(await collectConnection({ host: '127.0.0.1', port }));
    const decoded = connections.map(c => decodeConnection(c));
    assert.deepEqual(decoded.flatMap(d => d.messages.map(m => m.record)), [
      { trip: 'T1', boot: 2, seq: 3, span: [9, 13], power: -4 },
      { trip: 'T1', boot: 2, seq: 4, span: [13, 14], power: 2 },
      { trip: 'T0', boot: 1, seq: 3, span: [9, 13], power: -6, arrival: 40 },
    ]);
  } finally {
    relay.close();
    await once(relay, 'close');
  }
});

test('分片边界没有消息含义：逐字节喂入结果相同', async () => {
  const sessions = await wireSessions();
  // 每个连接各自独立，先转成字节再逐字节喂入。
  const bytes = Buffer.concat(sessions.map(c => Buffer.from(c.join(''), 'hex')));
  const onceMessages = decodeConnection([bytes]).messages.map(m => m.record);
  const bytewise = decodeBytewise(bytes).map(m => m.record);
  assert.deepEqual(bytewise, onceMessages);
  // 每个分片单独解码也能拼出同样的消息集合（按连接拼接）。
  const perChunk = sessions.flatMap(chunks => decodeConnection(chunks.map(c => Buffer.from(c, 'hex'))).messages)
    .map(m => m.record)
    .sort((a, b) => a.seq - b.seq);
  assert.deepEqual(perChunk, onceMessages.slice().sort((a, b) => a.seq - b.seq));
});

test('半个报文可以在下一次连接里续传', () => {
  const text = '{"channel":"power","session":2,"record":{"trip":"T1","boot":2,"seq":3}}\n';
  const half = text.length >> 1;
  // 同一解码器跨两次连接保留缓冲区。
  const decoder = createLineDecoder();
  assert.deepEqual(decoder.push(text.slice(0, half)), []);
  assert.equal(decoder.pending, text.slice(0, half));
  assert.deepEqual(decoder.push(text.slice(half)), [{ channel: 'power', session: 2, record: { trip: 'T1', boot: 2, seq: 3 } }]);
  assert.equal(decoder.pending, '');
  // 新解码器拿到后半段时必须拒绝，而不是把残片当成新报文。
  assert.throws(() => createLineDecoder().push(text.slice(half)), /不是合法 JSON/);
});

test('空连接与仅含空行的连接不产生消息', () => {
  assert.deepEqual(decodeConnection([]).messages, []);
  assert.deepEqual(decodeConnection([Buffer.from('\n\n')]).messages, []);
});

test('连接结束时的残行按无换行报文处理', () => {
  const messages = decodeConnection([Buffer.from('{"channel":"power","session":1,"record":{"trip":"T0"}}')]).messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].record.trip, 'T0');
});

test('残缺 JSON 与缺字段的报文会被拒绝', () => {
  assert.throws(() => decodeConnection([Buffer.from('{"channel":')]).flush, /不是完整 JSON/);
  assert.throws(() => decodeConnection([Buffer.from('{"session":1,"record":{}}\n')]), /缺少 channel/);
  assert.throws(() => decodeConnection([Buffer.from('{"channel":"power","record":{}}\n')]), /缺少 session/);
  assert.throws(() => decodeConnection([Buffer.from('{"channel":"power","session":1}\n')]), /缺少 record/);
  assert.throws(() => decodeConnection([Buffer.from('[]\n')]), /必须是对象/);
});

test('session 是来源局部键，不能当行程或 boot 用', async () => {
  const { records } = await readInput();
  const sessions = (await wireSessions()).map(chunks => chunks.map(c => Buffer.from(c, 'hex')));
  const { records: merged, sources } = mergeWireRecords(records, sessions);
  // 两段连接中 power|2 的来源各自独立；记录本身带 trip/boot。
  assert.ok(sources.some(s => s.session === 'power|2'));
  const allocation = allocateRegen(merged);
  // 旧 boot 的 T0 帧仍在，但被 boot 匹配规则保留为 T0 的帧而不是塞进 T1。
  assert.equal(allocation.trips.T1.frames.length, 2);
  assert.equal(allocation.trips.T0.frames.length, 1);
  assert.deepEqual(allocation.rejected, []);
});

test('回环数据与资料中的功率帧一致，不改变归段结论', async () => {
  const { records } = await readInput();
  const before = allocateRegen(records).trips.T1.segments;
  const sessions = (await wireSessions()).map(chunks => chunks.map(c => Buffer.from(c, 'hex')));
  const { records: merged } = mergeWireRecords({ ...records, power: [] }, sessions);
  const after = allocateRegen(merged).trips.T1.segments;
  assert.deepEqual(after, before);
});

test('未知 channel 不写入记录，只留在来源摘要里', async () => {
  const { records } = await readInput();
  const line = Buffer.from('{"channel":"gnss","session":9,"record":{"trip":"T1"}}\n');
  const { records: merged, sources } = mergeWireRecords(records, [[line]]);
  assert.equal(merged.power.length, records.power.length);
  assert.ok(sources.some(s => s.skipped?.includes('gnss')));
});
