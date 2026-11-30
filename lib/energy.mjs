// 回收能量归段。
//
// 合成里程与符号约定（见 README）：
//   * span 左闭右开 [start, end)，单位为合成里程；
//   * power 是区间内恒定平均功率，负值表示回收；
//   * 一帧能量 E = -power * (end - start)，回收为正、驱动为负；
//   * boot 标识一次上电/换电周期，seq 只在同一 boot 内唯一；
//   * 换电后旧 boot 的帧不能计入新一趟。
//
// 归段只用位置证据（路侧 gate 的 entry/exit 观测）：
//   * 观测区间退化为一点时，边界位置已确认；
//   * 边界仍是一个区间时，落在区间内的能量不能唯一分给相邻两段，
//     记为 contested，给出所在位置和量，而不是摊成一个“精确值”；
//   * 观测互相矛盾时，边界扩成包络区间并按同样方式记为 contested。
// 净电量（packNet）只在总量层校核，不拆到路段。

export const NEG_INF = Number.NEGATIVE_INFINITY;
export const POS_INF = Number.POSITIVE_INFINITY;

export function frameEnergy(frame) {
  const [start, end] = frame.span ?? [];
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) {
    throw new Error(`功率帧跨度无效 ${frame.trip} ${frame.boot}/${frame.seq}: ${JSON.stringify(frame.span)}`);
  }
  if (typeof frame.power !== 'number' || !Number.isFinite(frame.power)) {
    throw new Error(`功率帧功率无效 ${frame.trip} ${frame.boot}/${frame.seq}`);
  }
  return -frame.power * (end - start);
}

export function isRegen(frame) {
  return frame.power < 0;
}

export function frameKey(frame) {
  return `${frame.trip}|${frame.boot}|${frame.seq}`;
}

/** 帧相对所属行程是否为换电前的旧缓存。 */
export function frameStaleness(frame, tripById) {
  const trip = tripById.get(frame.trip);
  if (!trip) return { stale: true, reason: `未知行程 ${frame.trip}` };
  if (frame.boot !== trip.boot) {
    return { stale: true, reason: `boot 不符：帧 ${frame.boot}，行程 ${trip.boot}（换电前旧缓存）` };
  }
  return { stale: false, reason: null };
}

function validInterval(interval) {
  return Array.isArray(interval) && interval.length === 2 &&
    Number.isFinite(interval[0]) && Number.isFinite(interval[1]) && interval[1] >= interval[0];
}

function overlaps(a, b) {
  return Math.min(a[1], b[1]) >= Math.max(a[0], b[0]);
}

function gateKind(gate) {
  if (Array.isArray(gate.exit)) return { kind: 'exit', interval: gate.exit };
  if (Array.isArray(gate.entry)) return { kind: 'entry', interval: gate.entry };
  return null;
}

/**
 * 路线内的路段顺序（按路线里程正向）。显式 records.routes[routeId] 优先；
 * 否则由同路线各趟 gate 的 exit→entry 相邻关系推断。顺序是路线的结构属性，
 * 跨趟共用；边界位置始终按趟取值。
 */
export function routeOrder(records, routeId) {
  const explicit = records.routes?.[routeId];
  if (Array.isArray(explicit) && explicit.length) return explicit.slice();

  // 只从正向趟推断顺序；反向趟的 exit/entry 语义相反，会制造伪边。
  const tripIds = new Set((records.trips ?? [])
    .filter(t => t.route === routeId && !isReversed(t))
    .map(t => t.id));
  const gates = [...(records.gates ?? []), ...(records.late ?? [])].filter(g => tripIds.has(g.trip));
  const edges = new Map();
  for (const a of gates) {
    if (!validInterval(a.exit)) continue;
    for (const b of gates) {
      if (a === b || !validInterval(b.entry) || a.segment === b.segment) continue;
      if (!overlaps(a.exit, b.entry)) continue;
      if (!edges.has(a.segment)) edges.set(a.segment, new Set());
      edges.get(a.segment).add(b.segment);
    }
  }
  const nodes = [...new Set(gates.flatMap(g => [g.segment]))];
  for (const n of nodes) if (!edges.has(n)) edges.set(n, new Set());
  // 推断只用出现顺序作为并列时的稳定次序；字母序会把路段顺序排错。
  const rank = new Map(nodes.map((n, i) => [n, i]));
  const byRank = (a, b) => rank.get(a) - rank.get(b);

  const indegree = new Map(nodes.map(n => [n, 0]));
  for (const [, tos] of edges) for (const to of tos) indegree.set(to, (indegree.get(to) ?? 0) + 1);
  const queue = nodes.filter(n => indegree.get(n) === 0).sort(byRank);
  const order = [];
  while (queue.length) {
    const n = queue.shift();
    order.push(n);
    for (const to of [...edges.get(n)].sort(byRank)) {
      indegree.set(to, indegree.get(to) - 1);
      if (indegree.get(to) === 0) {
        queue.push(to);
        queue.sort(byRank);
      }
    }
  }
  return order.length === nodes.length ? order : nodes;
}

/**
 * 行程是否沿路线反向行驶。
 * 里程一律是“路线位置”，与行驶方向无关：span 始终按升序给出。
 * direction 'back'（返程）表示先经过路线末端；因此 gate 的 entry/exit
 * 在映射到路段边界时要对调。
 */
export function isReversed(trip) {
  if (trip.traversal === 'reverse') return true;
  if (trip.traversal === 'forward') return false;
  return trip.direction === 'back' || trip.direction === 'return';
}

/**
 * 按趟汇总边界观测，得到 [起点, 边界1, ..., 终点]。
 * 每条内部边界给出确定区间 [lo, hi]，以及观测明细。
 *
 * direction === 'back' 时，路侧里程沿反向递减：同一条位置边界上，
 * 反向趟的 gate 区间在投影到路线里程前要镜像（m → 总长 - m）。为了
 * 不依赖单趟总量，这里用该趟所有观测的最小/最大值定位者作为反向锚点。
 */
export function tripGeometry(records, trip, order) {
  const observations = [];
  for (const g of records.gates ?? []) {
    if (g.trip === trip.id) observations.push({ ...g, late: false });
  }
  for (const g of records.late ?? []) {
    if (g.trip === trip.id) observations.push({ ...g, late: true });
  }

  const n = order.length;
  const buckets = Array.from({ length: n + 1 }, () => []);
  const reversed = isReversed(trip);
  for (const gate of observations) {
    const g = gateKind(gate);
    if (!g) continue;
    const i = order.indexOf(gate.segment);
    if (i < 0) continue;
    if (!validInterval(g.interval)) {
      throw new Error(`gate 区间无效 ${trip.id} ${gate.segment}: ${JSON.stringify(g.interval)}`);
    }
    // 正向：exit 是段的高里程端 (i+1)，entry 是低里程端 (i)。
    // 反向：先遇到段的高里程端，故 exit 是低里程端 (i)，entry 是高里程端 (i+1)。
    let k;
    if (!reversed) k = g.kind === 'exit' ? i + 1 : i;
    else k = g.kind === 'exit' ? i : i + 1;
    buckets[k].push({
      interval: g.interval.slice(),
      kind: g.kind,
      segment: gate.segment,
      confirmed: g.interval[0] === g.interval[1],
      late: Boolean(gate.late),
      source: gate.source ?? (gate.late ? 'late' : 'gate'),
    });
  }

  const boundaries = Array.from({ length: n + 1 }, (_, k) => {
    const obs = buckets[k];
    const b = {
      index: k,
      observations: obs,
      unobserved: obs.length === 0,
      confirmed: false,
      conflict: false,
      contested: false,
      lo: NEG_INF,
      hi: POS_INF,
    };
    if (!obs.length) {
      // 端点未观测：位置不在路线内可控范围；内部边界未观测则完全未知。
      if (k === 0) { b.lo = NEG_INF; b.hi = NEG_INF; }
      else if (k === n) { b.lo = POS_INF; b.hi = POS_INF; }
      return b;
    }
    const lo = Math.max(...obs.map(o => o.interval[0]));
    const hi = Math.min(...obs.map(o => o.interval[1]));
    if (lo <= hi) {
      b.lo = lo;
      b.hi = hi;
      b.confirmed = lo === hi;
      b.contested = hi > lo;
    } else {
      // 观测矛盾：用包络区间表示“可能位置的全体”，仍不能唯一分配。
      b.conflict = true;
      b.contested = true;
      b.lo = Math.min(...obs.map(o => o.interval[0]));
      b.hi = Math.max(...obs.map(o => o.interval[1]));
    }
    return b;
  });

  const segments = order.map((name, i) => ({
    name,
    startBoundary: i,
    endBoundary: i + 1,
    // 确定在本段内的位置：晚于起点边界的所有可能位置，早于终点边界的所有可能位置。
    definite: [boundaries[i].hi, boundaries[i + 1].lo],
    // 可能在本段内的位置（含未确认边界带）。
    possible: [boundaries[i].lo, boundaries[i + 1].hi],
    // 正向趟里 GPS 里程只增不减；出口观测早于入口观测说明这趟是反向行驶。
    reversed,
  }));

  return { trip: trip.id, order, boundaries, segments };
}

function overlapLength(a, b) {
  return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));
}

function portions(energy, length, totalLength) {
  return energy * length / totalLength;
}

/**
 * 单帧归段。返回：
 *   segments   各段确定归属的能量（带符号）
 *   contested  不可唯一分配的边界带及其候选段
 *   unresolved 路线覆盖之外、无法归段的能量
 * 三者之和恒等于该帧能量。
 */
export function allocateFrame(frame, geometry) {
  const energy = frameEnergy(frame);
  const length = frame.span[1] - frame.span[0];
  const segments = {};
  const contested = [];
  const unresolved = [];

  for (const seg of geometry.segments) {
    const len = overlapLength(frame.span, seg.definite);
    if (len > 0) segments[seg.name] = portions(energy, len, length);
  }

  for (let k = 1; k < geometry.boundaries.length - 1; k++) {
    const b = geometry.boundaries[k];
    if (!b.contested) continue;
    const len = overlapLength(frame.span, [b.lo, b.hi]);
    if (len <= 0) continue;
    contested.push({
      boundary: k,
      at: [b.lo, b.hi],
      length: len,
      energy: portions(energy, len, length),
      candidates: [geometry.order[k - 1], geometry.order[k]],
      conflict: b.conflict,
    });
  }

  const known = Object.values(segments).reduce((s, e) => s + e, 0) +
    contested.reduce((s, c) => s + c.energy, 0);
  const remainder = energy - known;

  if (Math.abs(remainder) > 1e-9) {
    const first = geometry.boundaries[0];
    const last = geometry.boundaries[geometry.boundaries.length - 1];
    const reasons = [];
    if (frame.span[0] < first.hi) reasons.push('路线起点之前');
    if (frame.span[1] > last.lo) reasons.push('路线终点之后');
    if (!reasons.length) reasons.push('边界冲突导致无法定位');
    unresolved.push({ energy: remainder, reasons });
  }

  return {
    key: frameKey(frame),
    trip: frame.trip,
    boot: frame.boot,
    seq: frame.seq,
    span: frame.span.slice(),
    power: frame.power,
    energy,
    kind: energy > 0 ? 'regen' : 'drive',
    segments,
    contested,
    unresolved,
    // 核算不变量，正常应为 0。
    unbalance: energy - knowableEnergy({ segments, contested, unresolved }),
  };
}

function knowableEnergy(frame) {
  return Object.values(frame.segments).reduce((s, e) => s + e, 0) +
    frame.contested.reduce((s, c) => s + c.energy, 0) +
    frame.unresolved.reduce((s, u) => s + u.energy, 0);
}

function emptySegment(name) {
  return {
    name,
    regen: { attributed: 0, contested: 0, min: 0, max: 0 },
    drive: { attributed: 0, contested: 0, min: 0, max: 0 },
    net: { attributed: 0, min: 0, max: 0 },
    status: 'none',
    bands: [],
  };
}

function addSigned(seg, energy) {
  if (energy >= 0) seg.regen.attributed += energy;
  else seg.drive.attributed += -energy;
  seg.net.attributed += energy;
}

function addContested(seg, energy, band) {
  if (energy >= 0) seg.regen.contested += energy;
  else seg.drive.contested += -energy;
  seg.bands.push(band);
}

function finalize(seg) {
  seg.regen.min = seg.regen.attributed;
  seg.regen.max = seg.regen.attributed + seg.regen.contested;
  seg.drive.min = seg.drive.attributed;
  seg.drive.max = seg.drive.attributed + seg.drive.contested;
  seg.net.min = seg.regen.attributed - seg.drive.attributed - seg.drive.contested;
  seg.net.max = seg.regen.attributed + seg.regen.contested - seg.drive.attributed;
  if (seg.regen.contested > 0 || seg.drive.contested > 0) seg.status = 'bounded';
  else if (seg.regen.attributed > 0 || seg.drive.attributed > 0) seg.status = 'exact';
  else seg.status = 'none';
  seg.evidence = seg.status === 'exact' ? 'segment'
    : seg.status === 'bounded' ? 'segment-bounded'
    : 'none';
}

/**
 * 对整份记录归段。
 * 旧 boot 帧、未知行程帧、seq 冲突帧列入 rejected，不参与计算；
 * 相同键的重复帧只保留一份并列入 duplicates。
 */
export function allocateRegen(records, { trips: tripFilter = null } = {}) {
  const tripById = new Map((records.trips ?? []).map(t => [t.id, t]));
  const accepted = [];
  const rejected = [];
  const duplicates = [];
  const seen = new Map();

  for (const frame of records.power ?? []) {
    const stale = frameStaleness(frame, tripById);
    if (stale.stale) {
      rejected.push({ key: frameKey(frame), frame, reason: stale.reason, kind: 'stale' });
      continue;
    }
    const key = frameKey(frame);
    if (seen.has(key)) {
      const prev = seen.get(key);
      if (JSON.stringify(prev) === JSON.stringify(frame)) {
        duplicates.push({ key, frame, reason: '同一 boot/seq 的重复帧' });
      } else {
        rejected.push({ key, frame, reason: '同一 boot/seq 出现不同内容', kind: 'conflict' });
      }
      continue;
    }
    seen.set(key, frame);
    accepted.push(frame);
  }

  const trips = tripFilter ?? (records.trips ?? []).map(t => t.id);
  const routes = {};
  const result = { trips: {}, rejected, duplicates, routes };

  for (const tripId of trips) {
    const trip = tripById.get(tripId);
    if (!trip) continue;
    const order = routes[trip.route] ?? (routes[trip.route] = routeOrder(records, trip.route));
    const geometry = tripGeometry(records, trip, order);
    const frames = accepted
      .filter(f => f.trip === tripId)
      .sort((a, b) => a.span[0] - b.span[0] || a.boot - b.boot || a.seq - b.seq)
      .map(f => allocateFrame(f, geometry));

    const segments = {};
    for (const name of order) segments[name] = emptySegment(name);
    for (const frame of frames) {
      for (const [name, energy] of Object.entries(frame.segments)) {
        if (segments[name]) addSigned(segments[name], energy);
      }
      for (const c of frame.contested) {
        // 边界带内的能量整体可能落在任一相邻段，因此每段的上限都加上整段能量，
        // 而不是把能量对半分（对半分只会得到预测值，会低估上限）。
        for (const name of c.candidates) {
          if (!segments[name]) continue;
          addContested(segments[name], c.energy, {
            trip: frame.trip,
            frame: frame.key,
            boundary: c.boundary,
            at: c.at,
            energy: c.energy,
            with: c.candidates.find(x => x !== name),
            conflict: c.conflict,
          });
        }
      }
    }
    for (const seg of Object.values(segments)) finalize(seg);

    const totals = {
      energy: frames.reduce((s, f) => s + f.energy, 0),
      regen: frames.reduce((s, f) => s + Math.max(0, f.energy), 0),
      drive: frames.reduce((s, f) => s + Math.max(0, -f.energy), 0),
      attributedRegen: 0,
      contestedRegen: 0,
      unresolved: 0,
    };
    for (const seg of Object.values(segments)) totals.attributedRegen += seg.regen.attributed;
    // 边界带的能量只计一次，避免相邻段各自的上限被重复求和。
    totals.contestedRegen = frames.reduce(
      (s, f) => s + f.contested.reduce((x, c) => x + Math.max(0, c.energy), 0), 0);
    totals.unresolved = frames.reduce((s, f) => s + f.unresolved.reduce((x, u) => x + u.energy, 0), 0);

    result.trips[tripId] = {
      trip: { ...trip },
      config: { route: trip.route, direction: trip.direction, load: trip.load, setup: trip.setup },
      geometry,
      frames,
      segments,
      totals,
    };
  }

  return result;
}

/**
 * 净电量只约束总量。
 * packNet 为电池净变化（负值表示净充入）；aux 是支路辅助耗电区间 [lo, hi]。
 * 由功率帧推出的净变化 = -ΣE + aux，与 packNet 的区间相交即一致。
 * 即使一致，也不能据此证明任一坡段的回收量。
 */
export function meterCheck(records, allocation = allocateRegen(records)) {
  const checks = [];
  for (const m of records.meter ?? []) {
    const block = allocation.trips[m.trip];
    const aux = Array.isArray(m.aux) ? m.aux : [0, 0];
    const auxLo = Math.min(...aux);
    const auxHi = Math.max(...aux);
    const framesNet = block ? -block.totals.energy : null;
    const predicted = framesNet === null ? null : [framesNet + auxLo, framesNet + auxHi];
    let status = 'no-frames';
    if (framesNet !== null) {
      status = m.packNet >= predicted[0] - 1e-9 && m.packNet <= predicted[1] + 1e-9
        ? 'consistent' : 'inconsistent';
    }
    checks.push({
      trip: m.trip,
      boot: m.boot ?? null,
      packNet: m.packNet,
      aux: [auxLo, auxHi],
      framesNet,
      predicted,
      status,
      consistent: status === 'consistent',
      scope: 'total-only',
      note: '净电量只能校核总结果，不能拆分到路段',
    });
  }
  return checks;
}

export function meterFor(checks, tripId) {
  return checks.find(c => c.trip === tripId) ?? null;
}

/**
 * 已签试验原样保留当时的依据，只与本次推算并列展示，不覆盖。
 */
export function signedEvidence(records, allocation = allocateRegen(records)) {
  return (records.signed ?? []).map(s => {
    const derived = allocation.trips[s.trip]?.segments?.[s.segment] ?? null;
    const [lo, hi] = s.recovered;
    let relation = 'no-derived-evidence';
    if (derived && derived.status !== 'none') {
      if (hi < derived.regen.min - 1e-9 || lo > derived.regen.max + 1e-9) relation = 'disagrees';
      else if (derived.status === 'exact' && lo === hi && Math.abs(derived.regen.attributed - lo) <= 1e-9) relation = 'agrees';
      else relation = 'within-derived-range';
    }
    return {
      id: s.id ?? null,
      trip: s.trip,
      segment: s.segment,
      signed: [lo, hi],
      basis: '当时签署的依据',
      derived: derived ? {
        status: derived.status,
        attributed: derived.regen.attributed,
        min: derived.regen.min,
        max: derived.regen.max,
      } : null,
      relation,
      note: '已签依据原样保留，推算结果只作对照',
    };
  });
}

/**
 * 从节能结果反查某段证据链：哪些帧、哪些边界、哪些只是总量证据。
 */
export function traceSegment(records, allocation, tripId, segmentName) {
  const block = allocation.trips[tripId];
  if (!block) throw new Error(`未知行程 ${tripId}`);
  const seg = block.segments[segmentName];
  if (!seg) throw new Error(`行程 ${tripId} 没有路段 ${segmentName}`);
  const geometrySeg = block.geometry.segments.find(s => s.name === segmentName);
  const boundaries = [geometrySeg.startBoundary, geometrySeg.endBoundary].map(k => ({
    ...block.geometry.boundaries[k],
    observations: block.geometry.boundaries[k].observations.map(o => ({ ...o })),
  }));
  const frames = block.frames
    .filter(f => f.segments[segmentName] !== undefined || f.contested.some(c => c.candidates.includes(segmentName)))
    .map(f => ({
      key: f.key,
      span: f.span,
      power: f.power,
      energy: f.energy,
      attributed: f.segments[segmentName] ?? 0,
      contested: f.contested.filter(c => c.candidates.includes(segmentName)),
    }));
  const meter = meterFor(meterCheck(records, allocation), tripId);
  const signed = signedEvidence(records, allocation)
    .filter(s => s.trip === tripId && s.segment === segmentName);

  const verdict = seg.status === 'exact' ? 'segment-exact'
    : seg.status === 'bounded' ? 'segment-bounded'
    : meter ? 'total-only' : 'no-evidence';
  const explanation = {
    'segment-exact': '已确认边界把该段回收唯一归属；帧能量按里程比例可核算。',
    'segment-bounded': '进入或离开边界仍在观测区间内，只能给出该段回收的上下限。',
    'total-only': '没有覆盖该段的功率帧；净电量只能约束整趟总量，不能定位到该段。',
    'no-evidence': '既没有覆盖该段的功率帧，也没有净电量记录。',
  }[verdict];

  return {
    trip: tripId,
    segment: segmentName,
    verdict,
    explanation,
    detail: seg,
    boundaries,
    frames,
    meter: meter ? { ...meter, role: '总量证据，不能定位到路段' } : null,
    signed,
    derived: seg.status === 'none' ? null : {
      recovered: { min: seg.regen.min, max: seg.regen.max },
      status: seg.status,
    },
  };
}
