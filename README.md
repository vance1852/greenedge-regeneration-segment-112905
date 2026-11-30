# 回收能量归段与补传规划

给定一路侧的进入/离开观测、车载功率帧、换电 boot 和独立电池净量，回答三件事：

1. 每一段实际回收了多少，哪些量只能给出上下限（不能唯一分配）；
2. 哪两次试验在同路线、同方向、同载荷、同设备下可以比较，需要补传什么记录才能成立；
3. 收到补传回执后，只对受影响行程重新核定；已签试验保留当时依据。

只用 Node.js 24 标准库，无外部依赖。

## 运行

```sh
node --test                          # 全部测试（含 TCP 回环）
node report.mjs fixtures --pretty    # 第一份合成资料
node report.mjs fixtures/route2 --pretty
node input.mjs [资料目录]            # 输入摘要与清单
```

`report.mjs` 输出一个 JSON；`--pretty` 时额外在 stderr 打印补传建议。

## 资料目录

`manifest.json` 是权威清单：`{ 文件名: 原始字节 SHA-256 }`。清单里的每个文件都会校验；
`program.txt` 与 `records.json` 必需，其余 JSON（如 `receipts.json`）会一并解析。
任何未同步到清单的字节改动都会被拒绝。

### records.json

| 字段 | 含义 |
| --- | --- |
| `trips[]` | `{id, boot, route, direction, load, setup}`；`direction: 'back'` 表示沿路线反向行驶 |
| `power[]` | `{trip, boot, seq, span:[a,b), power}`；`power < 0` 为回收，能量 `E = -power·(b-a)` |
| `gates[]` | `{trip, segment, exit?:[..], entry?:[..]}`；区间退化为一点即已确认，否则只知范围 |
| `meter[]` | `{trip, boot, span, packNet, aux:[lo,hi]}`；净量只校核总量 |
| `late[]` | 补传/复核的路侧记录，参与边界汇总 |
| `signed[]` | `{trip, segment, recovered:[lo,hi], id}`；已签依据，原样保留 |
| `requests` | `{max, choices}`；补传请求上限与可用渠道 |
| `routes` | 可选，`{routeId: [段名…]}`；缺省时由 `exit→entry` 邻接推断 |
| `receipts` | 可选，与独立 `receipts.json` 同构，目录文件优先 |

约定：`span` 左闭右开；`boot` 标识换电周期，`seq` 仅 `boot` 内唯一；
里程一律是路线位置（与行驶方向无关，始终升序）；返程的 `entry/exit` 会自动映射到正确一侧。

## 归段规则

- 边界来自 gate 观测。观测区间缩成一点 → 已确认；仍是一个区间 → 该区间内的能量记为
  `contested`（不可唯一分配），该段回收给出 `[min, max]`。
- 多来源观测矛盾时，边界取包络并标 `conflict`，能量同样记 `contested`。
- 单帧横跨已确认边界时按里程比例分给两侧；每帧满足
  `确定归属 + contested + 路线外 = 帧能量`（`unbalance` 应为 0）。
- 段的 `regen.max` 可以是确定值加上整段 contested 能量，因此相邻段的 `max` 之和
  可能大于总回收；总量守恒看 `totals`，不看逐段上限相加。
- 换电前的旧帧（`frame.boot ≠ trip.boot`）进入 `rejected`，不参与任何计算；
  同 `boot/seq` 内容一致的重复帧去重，内容不同则拒绝。
- 净电量只做总量校核：`packNet ≈ -ΣE + aux`，记 `scope: 'total-only'`，
  不用于证明任何单段的回收。

## 有效性与可比性

每趟的证据级别：

- `segment`：有当前 boot 的功率帧、净量一致，且所有段边界已确认；
- `total`：净量一致，但存在边界未确认或某段完全无帧；
- `none`：缺帧、缺净量、净量不一致或配置不全。

两次试验可比较当且仅当 `route/direction/load/setup` 全部相同，且两侧都达到请求的级别。
`compareAll` 也会列出不可比的配对并给出原因（例如“载荷不同 full≠empty”），
空车下坡不能抵载货上坡。

## 补传规划

`planRequests` 枚举同配置对的缺口，按 `requests.max` 求最少的请求组合，使至少一对达到段级：

| 渠道 | 弥补 |
| --- | --- |
| `gate-fine` | 未确认的边界（给出更精细的进入/离开位置） |
| `battery-net-repeat` | 缺失或不一致的净量 |
| `power-retransmit` | 当前 boot 的功率帧 |
| `gate-retransmit` | 未上报的边界 |

已有对应回执（行程 + 渠道 + 路段，状态 `delivered/accepted`）的缺口不会重复请求。

## 回执与重算

`applyReceipts(records, allocation, receipts)` 把回执记录并入资料，只重算有补传记录的行程，
其余行程的核定对象原样复用。回执通过 `channel` 决定并入哪张表，未知渠道或状态非
`delivered/accepted` 的记录进入 `skipped`。若目录提供 `receipts.json`，报告会并列给出
重算前后的结果；`signed[]` 不随重算改变。

## 反查

`traceSegment(records, allocation, trip, segment)` 返回某段证据链与判定：

- `segment-exact` / `segment-bounded`：哪些帧、哪两个边界、量是多少、上下限如何；
- `total-only`：该段没有功率帧，净电量只能约束整趟总量；
- `no-evidence`：既无帧也无净量。

## 模块

- `lib/energy.mjs`：解码、归段、净量校核、已签依据、逐段反查
- `lib/validity.mjs`：证据级别、可比性、补传规划、回执重算
- `lib/wire.mjs`：换行分隔 JSON 的流式解码与 TCP 回环读取
- `input.mjs`、`report.mjs`：资料读取与命令行汇总

## 合成资料

- `fixtures/`：两趟同向载货试验（`T0`/`T1`），含跨段帧、同 `seq` 不同 `boot` 的旧帧、
  已签基线和一条净量记录；补传建议为给 `T0` 补一次净量。
- `fixtures/route2/`：三段路线 `crest/tunnel/yard`，含旧 boot 缓存、返程趟、载荷与设备
  配置不同的趟、缺净量的趟，以及 `receipts.json` 中的两条补传回执。
  补传建议为给 `S11` 精化一处边界；回执重算只动 `S11`、`S12`。
