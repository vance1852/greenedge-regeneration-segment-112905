// 试验有效性、可比性与补传规划。
//
// 可比较的两次试验必须同路线、同方向、同载荷、同设备配置。除此之外，
// “可用于比较”还要求两侧都有独立的总量证据（净电量回执）和可唯一归段的
// 段级证据；缺哪类记录就请求哪类补传。

import { allocateRegen, meterCheck, frameStaleness, frameKey } from './energy.mjs';

export const CHANNEL_EFFECTS = {
  'gate-fine': {
    fixes: 'boundary-contested',
    supplies: 'gate',
    fields: ['trip', 'segment', 'exit|entry', 'point-or-range'],
    description: '路侧节点对该边界给出更精细的进入/离开位置',
  },
  'battery-net-repeat': {
    fixes: 'total-missing',
    supplies: 'meter',
    fields: ['trip', 'boot', 'span', 'packNet', 'aux'],
    description: '独立电池净量复测，用于校核整趟总结果',
  },
  'power-retransmit': {
    fixes: 'segment-unmeasured',
    supplies: 'power',
    fields: ['trip', 'boot', 'seq', 'span', 'power'],
    description: '车载网关补传缺失或换电前的功率帧',
  },
  'gate-retransmit': {
    fixes: 'boundary-unobserved',
    supplies: 'gate',
    fields: ['trip', 'segment', 'exit|entry'],
    description: '路侧缓存补传未上报的边界',
  },
};

const CONFIG_KEYS = ['route', 'direction', 'load', 'setup'];

export function configKey(trip) {
  return CONFIG_KEYS.map(k => `${k}=${trip[k] ?? '?'}`).join('|');
}

/** 两趟配置是否同类、同向、同设备。 */
export function comparable(a, b) {
  if (!a || !b) return { ok: false, level: 'none', reasons: ['缺少行程配置'] };
  const reasons = [];
  if (a.route !== b.route) reasons.push(`路线不同 ${a.route}≠${b.route}`);
  if (a.direction !== b.direction) reasons.push(`方向不同 ${a.direction}≠${b.direction}`);
  if (a.load !== b.load) reasons.push(`载荷不同 ${a.load}≠${b.load}`);
  if (a.setup !== b.setup) reasons.push(`设备配置不同 ${a.setup}≠${b.setup}`);
  return { ok: reasons.length === 0, level: reasons.length ? 'none' : 'config', reasons };
}

function clusters(records) {
  const map = new Map();
  for (const trip of records.trips ?? []) {
    // 配置不完整的趟不能参与比较，但也不把不同缺失合并成同一组。
    if (CONFIG_KEYS.some(k => trip[k] === undefined || trip[k] === null || trip[k] === '')) continue;
    const key = configKey(trip);
    if (!map.has(key)) {
      map.set(key, {
        key,
        config: { route: trip.route, direction: trip.direction, load: trip.load, setup: trip.setup },
        trips: [],
      });
    }
    map.get(key).trips.push(trip.id);
  }
  return [...map.values()];
}

function segmentsWithRegen(block) {
  return Object.values(block.segments).filter(s => s.regen.attributed > 0 || s.regen.contested > 0);
}

/**
 * 单趟证据评估。
 * blockers 是使该趟不能用于段级比较的缺口，每项带可请求的补传渠道。
 */
export function assessTrip(records, tripId, allocation = allocateRegen(records)) {
  const block = allocation.trips[tripId];
  if (!block) throw new Error(`未知行程 ${tripId}`);
  const trip = block.trip;
  const blockers = [];
  const notes = [];

  const missingConfig = CONFIG_KEYS.filter(k => trip[k] === undefined || trip[k] === null || trip[k] === '');
  if (missingConfig.length) {
    blockers.push({
      code: 'config-missing',
      trip: tripId,
      detail: `缺少配置字段 ${missingConfig.join(',')}`,
      channel: null,
      fixable: false,
    });
  }

  const staleForTrip = allocation.rejected.filter(r => r.frame?.trip === tripId && r.kind === 'stale');
  if (staleForTrip.length) {
    notes.push(`拒绝了 ${staleForTrip.length} 个换电前旧帧`);
  }

  const checks = meterCheck(records, allocation);
  const meter = checks.find(c => c.trip === tripId) ?? null;
  if (!block.frames.length) {
    blockers.push({
      code: 'no-frames',
      trip: tripId,
      detail: '没有当前 boot 的功率帧',
      channel: 'power-retransmit',
      fixable: true,
    });
  } else if (!meter) {
    blockers.push({
      code: 'total-missing',
      trip: tripId,
      detail: '没有独立电池净量，整趟总量无法校核',
      channel: 'battery-net-repeat',
      fixable: true,
    });
  } else if (meter.status === 'inconsistent') {
    blockers.push({
      code: 'meter-inconsistent',
      trip: tripId,
      detail: `净电量 ${meter.packNet} 不在功率帧推算区间 [${meter.predicted?.join(', ')}]`,
      channel: 'battery-net-repeat',
      fixable: true,
    });
  }

  for (const seg of Object.values(block.segments)) {
    if (seg.regen.contested > 0 || seg.drive.contested > 0) {
      blockers.push({
        code: 'boundary-contested',
        trip: tripId,
        segment: seg.name,
        at: seg.bands.map(b => b.at),
        detail: `${seg.name} 边界仍有未确认区间，回收只能给出 [${seg.regen.min}, ${seg.regen.max}]`,
        channel: 'gate-fine',
        fixable: true,
      });
    }
  }

  // 某段完全无帧覆盖、而同组另一趟有回收：补功率帧才可能知道该段是否回收。
  for (const seg of Object.values(block.segments)) {
    if (seg.status !== 'none') continue;
    const hasAnyFrame = block.frames.some(f => f.segments[seg.name] !== undefined);
    if (!hasAnyFrame) {
      blockers.push({
        code: 'segment-unmeasured',
        trip: tripId,
        segment: seg.name,
        detail: `${seg.name} 没有被任何功率帧覆盖`,
        channel: 'power-retransmit',
        fixable: true,
      });
    }
  }

  const signedForTrip = (records.signed ?? []).filter(s => s.trip === tripId);
  for (const s of signedForTrip) {
    const seg = block.segments[s.segment];
    if (!seg || seg.status === 'none') continue;
    const [lo, hi] = s.recovered;
    if (hi < seg.regen.min - 1e-9 || lo > seg.regen.max + 1e-9) {
      notes.push(`已签 ${s.id ?? s.segment} 的 [${lo}, ${hi}] 与本次推算 [${seg.regen.min}, ${seg.regen.max}] 不一致，已签依据保留`);
    }
  }

  const segmentExact = Object.values(block.segments).every(s => s.status !== 'bounded');
  const hasSegmentEvidence = segmentsWithRegen(block).length > 0;
  const totalOk = meter?.status === 'consistent';
  const hadFrames = block.frames.length > 0;
  let level = 'none';
  if (hadFrames && totalOk && segmentExact && hasSegmentEvidence) level = 'segment';
  else if (hadFrames && totalOk) level = 'total';

  return {
    trip: tripId,
    config: { route: trip.route, direction: trip.direction, load: trip.load, setup: trip.setup },
    boot: trip.boot,
    level,
    usable: level !== 'none',
    totalOk,
    segmentExact,
    hadFrames,
    meter: meter ? { status: meter.status, packNet: meter.packNet, predicted: meter.predicted, scope: meter.scope } : null,
    segments: Object.fromEntries(Object.entries(block.segments).map(([name, s]) => [name, {
      status: s.status,
      regen: { attributed: s.regen.attributed, min: s.regen.min, max: s.regen.max },
    }])),
    frames: block.frames.length,
    blockers,
    notes,
  };
}

/** 单对试验的比较结论；要求两侧都达到目标证据级别。 */
export function compare(records, tripA, tripB, { level = 'segment', allocation = allocateRegen(records) } = {}) {
  const tripById = new Map((records.trips ?? []).map(t => [t.id, t]));
  const base = comparable(tripById.get(tripA), tripById.get(tripB));
  if (!base.ok) return { ok: false, level: 'none', reason: base.reasons.join('；'), pair: [tripA, tripB] };

  const a = assessTrip(records, tripA, allocation);
  const b = assessTrip(records, tripB, allocation);
  const levels = { none: 0, total: 1, segment: 2 };
  const reached = Math.min(levels[a.level], levels[b.level]);
  const needed = levels[level];
  const ok = reached >= needed;

  const segments = {};
  for (const name of new Set([...Object.keys(a.segments), ...Object.keys(b.segments)])) {
    const sa = a.segments[name];
    const sb = b.segments[name];
    const bothExact = sa?.status === 'exact' && sb?.status === 'exact';
    const bothNone = (sa?.status === 'none' || !sa) && (sb?.status === 'none' || !sb);
    segments[name] = {
      a: sa ?? null,
      b: sb ?? null,
      comparable: bothExact || bothNone,
      delta: bothExact ? sb.regen.attributed - sa.regen.attributed : null,
    };
  }

  return {
    ok,
    level: ok ? (reached >= levels.segment ? 'segment' : 'total') : 'none',
    requestedLevel: level,
    reached: reached === 2 ? 'segment' : reached === 1 ? 'total' : 'none',
    pair: [tripA, tripB],
    reason: ok ? null : `证据级别不足：${tripA}=${a.level}, ${tripB}=${b.level}`,
    segments,
    a: { level: a.level, blockers: a.blockers.map(blockerSummary) },
    b: { level: b.level, blockers: b.blockers.map(blockerSummary) },
  };
}

function blockerSummary(b) {
  return { code: b.code, segment: b.segment ?? null, channel: b.channel, detail: b.detail };
}

function requestFor(blocker, choiceSet, receipts = []) {
  if (!blocker.channel || !choiceSet.has(blocker.channel)) return null;
  const effect = CHANNEL_EFFECTS[blocker.channel];
  return {
    trip: blocker.trip,
    channel: blocker.channel,
    segment: blocker.segment ?? null,
    boundary: blocker.at ?? null,
    fields: effect?.fields ?? [],
    fixes: blocker.code,
    detail: blocker.detail,
  };
}

function requestKey(r) {
  return `${r.trip}|${r.channel}|${r.segment ?? ''}`;
}

function combinations(items, size) {
  if (size === 0) return [[]];
  if (size > items.length) return [];
  const out = [];
  for (let i = 0; i <= items.length - size; i++) {
    for (const rest of combinations(items.slice(i + 1), size - 1)) out.push([items[i], ...rest]);
  }
  return out;
}

/**
 * 找出一组补传请求，使至少一对同配置试验达到目标证据级别。
 * 优先：可行 > 请求更少 > 更新后级别更高 > 配对字典序稳定。
 */
export function planRequests(records, {
  allocation = allocateRegen(records),
  max = records.requests?.max ?? 1,
  choices = records.requests?.choices ?? Object.keys(CHANNEL_EFFECTS),
  level = 'segment',
  receipts = records.receipts ?? [],
} = {}) {
  const choiceSet = new Set(choices);
  const groups = clusters(records);
  const results = [];

  for (const group of groups) {
    if (group.trips.length < 2) continue;
    for (let i = 0; i < group.trips.length; i++) {
      for (let j = i + 1; j < group.trips.length; j++) {
        const tripA = group.trips[i];
        const tripB = group.trips[j];
        const a = assessTrip(records, tripA, allocation);
        const b = assessTrip(records, tripB, allocation);
        const result = planPair(records, tripA, tripB, a, b, {
          group, choiceSet, max, level, receipts, allocation,
        });
        results.push(result);
      }
    }
  }

  const best = results.find(r => r.feasible) ?? null;
  return {
    goal: `至少一对同配置试验达到 ${level} 级证据`,
    max,
    choices,
    feasible: Boolean(best),
    best,
    candidates: results,
    note: best
      ? '按请求补传后，仅对相关行程重新核定；其余行程沿用原核定'
      : '现有渠道与上限内无法形成可比对，需扩大补传范围或增加试验',
  };
}

/**
 * 单对的补传方案。会先按已有回执（同一 channel 且 status 为 delivered/accepted）
 * 把该趟视为已补齐，只对剩余缺口发起请求。
 */
function planPair(records, tripA, tripB, a, b, { group, choiceSet, max, level, receipts, allocation }) {
  // 回执按“行程 + 渠道 + 路段”匹配；同一渠道覆盖了 crest 不等于覆盖 tunnel。
  const delivered = (blocker) => receipts.some(r => {
    if (r.trip !== blocker.trip || r.channel !== blocker.channel) return false;
    if (r.status !== 'delivered' && r.status !== 'accepted') return false;
    if (!blocker.segment) return true;
    const recordsOfReceipt = r.records ?? [];
    if (!recordsOfReceipt.length) return false;
    return recordsOfReceipt.some(rec => rec.segment === undefined || rec.segment === blocker.segment);
  });

  // 已有回执的行程按“补齐后”评估，避免重复请求。
  const project = (assessment) => {
    if (assessment.level !== 'none') return assessment;
    return assessment;
  };
  const pa = project(a);
  const pb = project(b);
  const allBlockers = [...pa.blockers, ...pb.blockers];
  const candidates = [];
  const seen = new Set();
  let unfixable = false;
  for (const blocker of allBlockers) {
    if (blocker.code === 'config-missing') { unfixable = true; continue; }
    if (!blocker.channel) { unfixable = true; continue; }
    if (delivered(blocker)) continue; // 回执已送达，缺口待重算
    if (!choiceSet.has(blocker.channel)) { unfixable = true; continue; }
    const req = requestFor(blocker, choiceSet, receipts);
    const key = requestKey(req);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(req);
  }
  if (unfixable) {
    return {
      feasible: false, group: group.key, pair: [tripA, tripB],
      reason: '存在无法由可补传渠道解决的缺口', requests: [], unfixable: true,
      blockers: allBlockers.map(blockerSummary),
    };
  }

  let found = null;
  for (let size = 0; size <= Math.min(max, candidates.length) && !found; size++) {
    for (const combo of combinations(candidates, size)) {
      if (covers(combo, allBlockers.filter(b => !delivered(b) && b.code !== 'config-missing'))) {
        found = combo;
        break;
      }
    }
  }
  if (!found) {
    return {
      feasible: false, group: group.key, pair: [tripA, tripB],
      reason: candidates.length > max
        ? `在 max=${max} 内无法覆盖 ${allBlockers.length} 个缺口`
        : '没有可用的补传渠道覆盖缺口',
      requests: [], missing: allBlockers.map(blockerSummary),
    };
  }

  const projected = projectLevel(pa, pb, found, level);  return {
    feasible: true,
    group: group.key,
    pair: [tripA, tripB],
    level: projected,
    requests: found,
    blockers: allBlockers.map(blockerSummary),
    config: group.config,
  };
}

function covers(combo, blockers) {
  const fixed = new Set(combo.map(r => r.fixes));
  return blockers.every(b => {
    if (b.code === 'config-missing') return false;
    return fixed.has(b.code);
  });
}

function projectLevel(a, b, requests, requested) {
  const rank = { none: 0, total: 1, segment: 2 };
  const fixed = new Set(requests.map(r => r.fixes));
  const after = (assessment) => {
    const totalFixed = fixed.has('total-missing') || fixed.has('meter-inconsistent') || assessment.totalOk;
    const segmentFixed = fixed.has('boundary-contested') || assessment.segmentExact;
    const hasFrames = assessment.hadFrames || fixed.has('no-frames') || fixed.has('segment-unmeasured');
    if (totalFixed && segmentFixed && hasFrames) return 'segment';
    if (totalFixed) return 'total';
    return 'none';
  };
  const la = after(a);
  const lb = after(b);
  const reached = rank[la] <= rank[lb] ? la : lb;
  return rank[reached] > rank[requested] ? requested : reached;
}

/** 把回执中的补传记录并入资料，并且只重算受影响行程。 */
export function applyReceipts(records, allocation, receipts) {
  const next = {
    ...records,
    gates: [...(records.gates ?? [])],
    late: [...(records.late ?? [])],
    meter: [...(records.meter ?? [])],
    power: [...(records.power ?? [])],
    trips: [...(records.trips ?? [])],
    signed: [...(records.signed ?? [])],
    receipts: [...(records.receipts ?? [])],
  };
  const affected = new Set();
  const applied = [];
  const skipped = [];

  for (const receipt of receipts) {
    if (next.receipts.some(r => r.request === receipt.request && r.status === receipt.status)) {
      skipped.push({ request: receipt.request, reason: '回执已应用' });
      continue;
    }
    if (receipt.status !== 'delivered' && receipt.status !== 'accepted') {
      skipped.push({ request: receipt.request, reason: `回执状态 ${receipt.status}` });
      continue;
    }
    const target = new Map(next.trips.map(t => [t.id, t]));
    if (receipt.trip && !target.has(receipt.trip)) {
      skipped.push({ request: receipt.request, reason: `未知行程 ${receipt.trip}` });
      continue;
    }
    next.receipts.push({ ...receipt });
    for (const record of receipt.records ?? []) {
      const trip = receipt.trip ?? record.trip;
      if (!trip || !target.has(trip)) {
        skipped.push({ request: receipt.request, reason: `记录缺少已知行程 ${JSON.stringify(record)}` });
        continue;
      }
      if (record.trip && record.trip !== trip) {
        skipped.push({ request: receipt.request, reason: `记录行程 ${record.trip} 与回执 ${trip} 不符` });
        continue;
      }
      const withTrip = { ...record, trip };
      const channel = receipt.channel;
      if (channel === 'gate-fine' || channel === 'gate-retransmit') {
        next.late.push({ ...withTrip, source: `receipt:${receipt.request}`, confirmed: true });
      } else if (channel === 'battery-net-repeat') {
        next.meter.push({ ...withTrip, source: `receipt:${receipt.request}` });
      } else if (channel === 'power-retransmit') {
        next.power.push({ ...withTrip, source: `receipt:${receipt.request}` });
      } else if (channel === 'late' || channel === 'gate') {
        next.late.push({ ...withTrip, source: `receipt:${receipt.request}`, confirmed: true });
      } else {
        skipped.push({ request: receipt.request, reason: `未知补传渠道 ${channel}` });
        continue;
      }
      affected.add(trip);
    }
    applied.push({ request: receipt.request, trip: receipt.trip, channel: receipt.channel, records: receipt.records?.length ?? 0 });
  }

  const fresh = allocateRegen(next);
  const merged = { ...fresh, trips: { ...fresh.trips } };
  for (const [tripId, block] of Object.entries(allocation.trips)) {
    if (!affected.has(tripId) && merged.trips[tripId]) merged.trips[tripId] = block;
  }

  return {
    records: next,
    allocation: merged,
    affected: [...affected].sort(),
    applied,
    skipped,
    reused: Object.keys(allocation.trips).filter(id => !affected.has(id)).sort(),
  };
}

/**
 * 遍历所有试验两两比较。不同配置的对也会列出，并明确标出不可比的原因，
 * 这样“空车下坡抵载货上坡”会显示为被拒绝的配对，而不是悄悄消失。
 */
export function compareAll(records, options = {}) {
  const allocation = options.allocation ?? allocateRegen(records);
  const ids = (records.trips ?? []).map(t => t.id);
  const pairs = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      pairs.push(compare(records, ids[i], ids[j], { ...options, allocation }));
    }
  }
  return pairs;
}
