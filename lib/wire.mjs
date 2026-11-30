// TCP 回环接入：把分片的换行分隔 JSON 报文还原成记录流。
//
// 分片边界没有消息含义；一次连接可以携带 0 个、1 个或多个完整报文，
// 也可以只携带半个报文，剩余部分必须在下一个连接里继续。channel 标明
// 记录种类，session 是来源局部键（不同来源可有相同 session），record 为原记录。

import { connect } from 'node:net';

/**
 * 增量解码器。push 返回本次新完整的消息；flush 处理连接结束时留下的残行。
 */
export function createLineDecoder() {
  let buffer = '';
  let failed = null;
  return {
    push(text) {
      if (failed) throw failed;
      buffer += text;
      const messages = [];
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        try {
          messages.push(JSON.parse(line));
        } catch (cause) {
          failed = new Error(`报文不是合法 JSON: ${line.slice(0, 80)}`, { cause });
          throw failed;
        }
      }
      return messages;
    },
    flush() {
      if (failed) throw failed;
      const rest = buffer.trim();
      buffer = '';
      if (!rest) return [];
      try {
        return [JSON.parse(rest)];
      } catch (cause) {
        failed = new Error(`连接结束时残留的不是完整 JSON: ${rest.slice(0, 80)}`, { cause });
        throw failed;
      }
    },
    get pending() {
      return buffer;
    },
  };
}

export function sessionKey(message) {
  return `${message.channel}|${message.session}`;
}

function validate(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new Error(`报文必须是对象: ${JSON.stringify(message)?.slice(0, 80)}`);
  }
  if (typeof message.channel !== 'string' || !message.channel) {
    throw new Error('报文缺少 channel');
  }
  if (message.session === undefined || message.session === null) {
    throw new Error(`报文缺少 session: ${JSON.stringify(message).slice(0, 80)}`);
  }
  if (!message.record || typeof message.record !== 'object' || Array.isArray(message.record)) {
    throw new Error(`报文缺少 record: ${JSON.stringify(message).slice(0, 80)}`);
  }
}

/** 一次连接的字节 -> 消息与按来源分组的原始记录。 */
export function decodeConnection(chunks) {
  const decoder = createLineDecoder();
  const messages = [];
  for (const chunk of chunks) messages.push(...decoder.push(Buffer.from(chunk).toString('utf8')));
  messages.push(...decoder.flush());

  const bySession = new Map();
  for (const message of messages) {
    validate(message);
    const key = sessionKey(message);
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(message.record);
  }
  return { messages, bySession };
}

/** 逐字节喂入也应得到同样的消息序列（用于证明分片边界没有含义）。 */
export function decodeBytewise(buffer) {
  const decoder = createLineDecoder();
  const messages = [];
  const bytes = Buffer.from(buffer);
  for (let i = 0; i < bytes.length; i++) messages.push(...decoder.push(bytes.subarray(i, i + 1).toString('utf8')));
  messages.push(...decoder.flush());
  return messages;
}

/** 用 net 连接收集一次 TCP 流直到对端结束，返回原始分片。 */
export async function collectConnection({ host, port, timeout = 5000 } = {}) {
  const socket = connect({ host, port });
  const chunks = [];
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连接 ${host}:${port} 超时`));
    }, timeout);
  });
  try {
    await Promise.race([
      (async () => {
        for await (const chunk of socket) chunks.push(chunk);
      })(),
      timeoutPromise,
    ]);
    return chunks;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把连接得到的记录按 channel 合并进业务资料。
 * session 只是来源局部键，不能当作行程或 boot；记录本身必须自带 trip/boot。
 * 返回新的记录集合与来源摘要，不改动原对象。
 */
export function mergeWireRecords(records, connections) {
  const next = {
    ...records,
    power: [...(records.power ?? [])],
    gates: [...(records.gates ?? [])],
    late: [...(records.late ?? [])],
    meter: [...(records.meter ?? [])],
  };
  const sources = [];
  for (const [index, chunks] of connections.entries()) {
    const { messages, bySession } = decodeConnection(chunks);
    for (const [key, list] of bySession) {
      sources.push({ connection: index, session: key, count: list.length });
    }
    for (const message of messages) {
      const record = message.record;
      if (message.channel === 'power') next.power.push(record);
      else if (message.channel === 'gate') {
        if (Array.isArray(record.exit)) next.gates.push(record);
        else next.late.push(record);
      } else if (message.channel === 'meter') next.meter.push(record);
      else sources.push({ connection: index, session: sessionKey(message), skipped: `未知 channel ${message.channel}` });
    }
  }
  return { records: next, sources };
}
