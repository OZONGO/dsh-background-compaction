# dsh-background-compaction

[![npm](https://img.shields.io/npm/v/dsh-background-compaction.svg)](https://www.npmjs.com/package/dsh-background-compaction)
[![license](https://img.shields.io/npm/l/dsh-background-compaction.svg)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.1%2B-4d6bfe)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的**后台上下文压缩**插件。

DSH 是等上下文已经很紧张时才压缩，而且是**同步**的：模型在写摘要，这一轮就停在那里。
本插件把这件活提前做——在压缩阈值的一个比例处就开始总结，把结果留在内存里，等下一个
step 边界用**零次模型调用**换进去。用户不用再等摘要。

中文 | [English](README.en.md)

---

## 为什么

压缩慢的不是输入——对话前缀本来就在提供方的 KV 缓存里。慢的是**输出**：交接摘要动辄
几百 token，一个字一个字生成，而生成期间用户就卡在那一轮里。

所以唯一有效的办法是把生成挪到没人等的窗口里。这就是本插件做的事：

```
第 N-1 轮  上下文越过压缩阈值的 85%
           └─ 插件：起一个游离任务，总结
                      [首个可压缩节点 .. 上一轮结束]
                      （不写日志、不持锁，用户继续用）

第 N 轮    摘要已就绪
           └─ 插件在 agent/pre-step：
                compaction/start
                summarize() -> 直接返回 held 结果          （0 次模型调用）
                compaction/summary + user/message（替换）
                compaction/end                            （毫秒级）
              本轮请求 = system + 摘要 + 上一轮原文 + 本轮消息
```

换入之后模型看到的是**摘要 + 上一整轮原文**，工作线索不会断，也不用重读全部历史。

## 环境要求

| | |
|---|---|
| DSH | `0.3.0-rc.1` 或更高的 `0.3.x`（写在 `engines.dsh` 里） |
| Node.js | `>= 22.12.0`（DSH 本体可能要求更高） |
| Profile | 桌面版或 Web 版；插件需要宿主平面和 `settings.section` 插槽 |

DSH 版本由宿主把关：低版本会打出 `skipping profile bundle "dsh-background-compaction"`，
插件页把它标为不兼容。

## 安装

装进 **profile**，不要装进 DSH 安装目录。

```bash
cd ~/.dsh/profiles/desktop          # 或你在用的 profile
pnpm add dsh-background-compaction@0.3.0
```

然后注册 bundle 并重启 DSH：

```json
{
  "dsh": { "profile": { "bundles": ["…", "dsh-background-compaction"] } },
  "dependencies": { "dsh-background-compaction": "0.3.0" }
}
```

必须重启：宿主代码不支持热加载。

如果要从本地检出改代码，用真正的链接而不是拷贝：

```bash
pnpm add file:E:/AI/workspace/dsh-plugin/dsh-background-compaction
```

### 确认加载

宿主日志里必须有：

```
background-compaction: engine ready (auto=true, startRatio=0.85, maxFailures=2, state=…)
```

并且 **设置 → 后台压缩** 页面底部的 `build b10` 要能对上。这个戳是唯一能判断渲染进程
到底加载了哪一版客户端 bundle 的手段——Electron 会一直沿用旧的，直到窗口重载。

## 使用

### 自动

什么都不用做。上下文到达 `thresholdTokens × autoTriggerRatio`（默认 `0.85`）时插件
开始后台总结；摘要就绪后的下一步把它提交进去。

### `/bcompact [消息]`

| 输入 | 行为 |
|---|---|
| `/bcompact 继续改登录页` | 起后台压缩，同时把这段文字作为普通用户消息**立即**发出；它**之后**的那一轮才用摘要 |
| `/bcompact` | 只起压缩，不产生回合 |

命令处理器跑在回合之外，因此不能调用 `compactRegion`（它要求 open turn）。所以它做两件事：
起游离总结任务 + 用 `agent.followup(...)` 把尾随文字交回 agent——和 `/plan <text>` 同一套
机制。如果摘要已经就绪，`/bcompact` 只报告这件事，不会再起一个。

手动路径的有用性下限比自动路径低得多：`/bcompact` 接受低到 **512 token** 的区间，而自动
路径要求至少 `thresholdTokens × minShadowedRatio`（200k 窗口约 6.9k token），因为自动压一个
很小的区间纯属浪费。

### 设置页

**设置 → 后台压缩**，三项，改完立即生效，不用重启：

| 字段 | 范围 | 含义 |
|---|---|---|
| 自动触发比例 | `0.1 – 0.99` | 达到 `thresholdTokens × 该值` 时开始生成；默认 `0.85` |
| 摘要模型 | provider / model，或「跟随当前对话」 | 默认跟随当前对话所用的模型 |
| 失败熔断次数 | `0 – 10` | 同一条摘要路由（`provider/model`）连续失败达到该次数后停止后台生成；`0` 表示立即停止。失败按路由计数、不是进程全局，所以一个被限流的模型不会连带静音使用其它路由的会话。经过 `failureCooldownMs` 后放行一次探针，成功即闭合该路由的熔断；切换摘要模型会重置计数 |

模型下拉列表来自 `ctx.remote.models.catalog()`，所以能选到这套部署真正在路由的
`summarizationProvider` / `summarizationModel`。

字段下方有一张只读的**运行状态**卡片，显示宿主暴露的诊断信息：按状态分的暂存摘要数
（生成中 / 就绪）、最近一次换入（时间 · 来源 · 区间 · 压缩 token）、最近一次闸门拒绝原因，
以及当前处于熔断中的路由。

## 阈值不是窗口的 80%

DSH 的 `thresholdTokens` 并不只是 `contextWindow × thresholdRatio`，压力预算会把它压下来，
真实触发点比多数人以为的低得多：

```
contextWindow           200 000
预留输出                 65 536   （maxTokens，默认取 headroomTokens）
messageBudget        = 200 000 − 65 536 = 134 464
pressureBudget       = 134 464 − 65 536 =  68 928
thresholdTokens      = min(200 000 × 0.8, 68 928) = 68 928
85% 起手             = 58 589
```

本插件所有比例都是**相对 `thresholdTokens`** 表达的，从不用绝对 token 常量——为某个窗口
调好的绝对常数换个窗口就会把功能悄悄关掉。`test/spec.test.js` 把 200k 这个例子钉在
`68928`，DSH 的算术一变就会红。

## 配置

### bundle patch 或 profile patch

```yaml
- id: background-compaction
  name: 'dsh-background-compaction'
  config:
    # BasicCompactionEngine 的键原样透传：
    # thresholdRatio, headroomTokens, retainRatio, retainTokens,
    # summarizationProvider, summarizationModel, maxTokens,
    # compactionRetries, maxOverflowRetries, modelPolicies, auto
    background:
      startRatio: 0.85           # 达到阈值的这个比例开始生成
      tailRatio: 0.5             # 逐字保留的尾巴上限（相对 thresholdTokens）；超长回合退回 retainTokens 切点
      minShadowedRatio: 0.1      # 被压缩区间的最小有用长度（相对 thresholdTokens）
      cacheWarmMs: 300000        # 最近一次路由请求超过该时长就不启动
      holdTtlMs: 900000          # 就绪摘要的最长存活时间
      maxSessions: 8             # 同时保留摘要的会话数
      maxFailures: 2             # 同一摘要路由连续失败多少次打开熔断
      failureCooldownMs: 300000  # 熔断打开后多久放行一次探针
```

`background` 段在**加载时**校验，不是等到第一次触发：`startRatio` 不在 `(0,1)`、时长是负数、
`minShadowedRatio` 没有低于 `startRatio`，都会让这一行直接失败并给出可操作的信息。
一个悄悄失效的配置比一个坏掉的配置更难查。

`startRatio` 与 `maxFailures` 只在**设置页写入同一个键之前**取 YAML；写之后就归设置文件。
`cacheWarmMs` 与 `holdTtlMs` 设为 `0` 分别表示关掉冷缓存闸门与过期。

### 设置文件

设置页写的是 `<DSH_HOME>/background-compaction/config.json`（默认
`~/.dsh/background-compaction/config.json`）。可以手改，下次加载生效；设置页则是即时生效。

```json
{
  "$schema": 1,
  "autoTriggerRatio": 0.85,
  "summarizationModel": { "provider": "", "model": "" },
  "maxFailures": 2
}
```

优先级：**设置文件 > YAML 配置 > 内置默认值**。只有文件里**真正出现**的键才覆盖 YAML，
所以设置页永远不会把你没碰过的字段顺手钉死。`provider`/`model` 的空串对表示「跟随当前对话」，
此时设置页会显示实际生效的模型。

写入是原子的（`tmp` → `fsync` → `rename`）；文件坏了也不会挡住加载：插件记一条诊断，
然后继续用 YAML 的值。

## 0.3.0 的关键行为

### 先剪枝、再摘要

DSH 的压力路径（`compactPressure`）会先对超长工具结果跑一遍零模型的
`toolResultPruner.pruneSession()` 再重新测量；剪完就回到 `thresholdTokens` 之下的话直接
返回、不做摘要。本插件在自己接管的路径上复现这个顺序：

- `totalTokens ≥ thresholdTokens` 时，在换入 held 摘要或走同步兜底之前先剪一次并重测；
- 剪枝单独把压力解决掉 → 丢弃 held 摘要（`reason=pruned-below-threshold`），本 step 不压缩；
- 剪完仍高于阈值 → 照常换入或继续。

Web/桌面组合里 `dsh-web-app` 禁用了宿主平面的 `tool-result-pruner`，把它装进每个 preset 的
isolate 组，所以插件先用 `ctx.get('toolResultPruner')`（宿主平面有该服务的组合），拿不到
再走 `agentPresets.serviceFor(agent, 'toolResultPruner')`。剪枝替换了 held 摘要区间内的
节点时，插件还会通过 `compaction/prune` 事件立即作废该摘要（`reason=pruned-into-span`）。

### 长回合：`retainTokens` 兜底切点

区间通常止于最新一条用户消息之前，把最近一整轮原样留下。一个长回合（多次工具调用）本身
就可能超过逐字尾巴上限 `tailRatio × thresholdTokens`。这时 `selectRange` 不再直接跳过等到
下一条用户消息，而是退回到基类的保留规则：在当前回合内部按「保留 `retainTokens` 后缀」的
工具配对平衡切点切分（`retainTokens` 取路由策略解析值，200k 默认配置约 21.5k token）。
这样生成的 held 摘要记录 `tailMode: 'retain'`（普通切分是 `'turn'`）；失效校验随后允许尾巴
一直到 `max(tailRatio × thresholdTokens, 生成时的尾巴)`，超过才丢弃。

### 摘要在什么情况下被丢弃

一份 held 摘要最多用一次，而且只在它仍然精确描述「即将被压缩的那段前缀」时才用。下面每一条
都是因为用错摘要会悄悄污染模型看到的上下文；丢掉它最多多花一次调用。

| 条件 | 结果 |
|---|---|
| 还没 `ready` | 没有可换的东西 |
| 重放指纹不一致 | `summarize()` 回退真实调用 |
| 路由的 provider/model 变了 | 丢弃 |
| surface 首节点变了 | 丢弃 |
| 区间在 surface 里已不存在 | 丢弃 |
| 工具结果剪枝替换了区间内的节点（`compaction/prune`） | 立即丢弃 |
| 尾巴超过 `max(tailRatio × thresholdTokens, 生成时的尾巴)` | 丢弃 |
| 超过 `holdTtlMs` | 丢弃 |
| 存在未匹配的 `compaction/start` | 不启动新任务 |
| 该标记早于最新的 `session/end-seed` | 上个进程生命周期的陈旧标记，**不算锁** |
| 该摘要路由连续失败 ≥ `maxFailures` | 该路由熔断打开，直到 `failureCooldownMs` 后放行一次探针 |
| 换入时别的压缩占着锁（`busy`） | 摘要保留，下一个 step 边界再试 |

任何 `compaction/start`——包括 `/compact` 与上下文溢出恢复——都会**立即中止**在飞的
后台总结。

子 agent 会话（`delegationDepth > 0`）从不预计算：它们上下文短，收益抵不上成本，
继续走原生同步路径。

## 日志与证据

插件打出的每一行都以 `background-compaction:` 开头。

| 日志 | 含义 |
|---|---|
| `engine ready …` | 引擎挂载完成 |
| `started session=… origin=auto\|bcompact mode=turn\|retain range=… shadowed=~…t` | 后台生成开始 |
| `held ready session=… ms=… usage=…` | 摘要可用 |
| `swap hit session=… range=… shadowed=~…t modelCalls=0` | 零模型调用换入成功 |
| `pruned session=… count=… removedChars=… before=… after=… threshold=… resolved=…` | 阈值处跑了零模型的工具结果剪枝 |
| `discarded summary session=… reason=…` | 失效丢弃，原因见上表 |
| `held failed session=… route=… failures=n/m: …` | 后台生成失败，计入该路由的熔断 |
| `summarize miss … held=…` | 指纹没命中，跑了一次真实总结 |
| `skip session=… reason=…` | 某个闸门拒绝启动（同一状态只记一次） |

换入成功还会写 `<DSH_HOME>/background-compaction/last-swap.json`：

```json
{
  "at": 1765500000000,
  "sessionId": "session-…",
  "origin": "bcompact",
  "range": { "start": 4, "end": 88 },
  "shadowedTokens": 41230,
  "shadowedTokenCount": 40120,
  "summaryChars": 3180,
  "tailTokens": 4310,
  "tailMode": "turn",
  "thresholdTokens": 68928,
  "totalTokensBefore": 46840,
  "messageCount": 4,
  "messages": [
    { "role": "system", "chars": 1180, "head": "You are a coding agent…" },
    { "role": "user",   "chars": 1900, "head": "This is an automatically generated checkpoint…" },
    { "role": "user",   "chars": 220,  "head": "继续改登录页" },
    { "role": "assistant", "chars": 3400, "head": "好的，我先看一下…" }
  ]
}
```

`messages` 来自提交**之后**的 `session.deriveMessages()`。surface 是纯投影，所以这些就是
下一个请求真正发出去的内容。

`range` 是**被替换的 surface 区间**（`result.shadowedRange`），不是 `compaction/*` 标记
事件的 seq。`shadowedTokens` 与 `tailTokens` 同量纲（按路由定价）；`shadowedTokenCount`
是引擎写进持久日志的启发式计数。

## 兼容性

| 插件 | DSH | 说明 |
|---|---|---|
| `0.3.x` | `0.3.0-rc.1` 及以上 | 当前线；`engines.dsh: ^0.3.0-rc.1` |
| `0.2.x` | `0.3.0-rc.1` 及以上 | 上一条线，没有下面的 0.3.0 行为 |
| `0.1.x` | `0.2.1-rc.2 … 0.2.3` | 更早一线，只有 `peerDependencies` |

### 0.3.0 更新

- **先剪枝、再摘要**：压力路径先跑零模型的 `toolResultPruner`（宿主平面或 preset 的
  isolate 组都能取到），剪完低于阈值就不再换入/摘要；`compaction/prune` 落进 held 区间时
  立即作废该摘要。
- **长回合尾窗兜底**：逐字尾巴超过上限时退回基类 `retainTokens` 平衡切点，不再整轮放弃；
  `held` 与 `last-swap.json` 记录 `tailMode`。
- **熔断器按摘要路由隔离**：失败按 `provider/model` 计数，一条路由故障不再连带静音其它路由；
  切换摘要模型会重置计数。
- **可观测性**：`remote.get()` 增加 `diagnostics`（暂存摘要状态计数、最近一次换入、最近一次
  跳过原因、熔断中的路由）；设置页新增只读「运行状态」卡片（`build b10`）。
- **切模型行为更正**：`agent/pre-step` 带 `modelSelection` 时，pre-step 期间会话日志的
  request header 仍指向旧路由；已就绪的 held 摘要会照常在切换这一步换入（用旧路由预算）。
  README 旧版说它会被「路由变化」规则丢掉，已更正并用 `test/swap.test.js` 钉住。

### 0.3.0-rc.1 兼容修复（0.2.x 引入）

| 变化 | 修之前的表现 | 处理 |
|---|---|---|
| `BasicCompactionEngine.static inject` 新增 `sessionProjections`，父类构造函数里就要用它注册投影 | 子类的 `static inject` 会整表替换父类的表，于是不再等待该服务；只要它没有恰好先挂好，就是 `Cannot read properties of undefined (reading 'register')` | `static inject` 补上 `sessionProjections` |
| 模型目录离开 Session 控制器（`remote.session.modelCatalog()` → `remote.models.catalog()`，0.2.3-alpha.3） | 设置页永远显示「模型目录不可用」 | 客户端改调 `ctx.remote.models.catalog()`，并注入 `remote.models` |
| `@deepseek-ai/dsh-session` 不再是插件，`Session`/`SessionStore` 迁到 `@deepseek-ai/dsh-session-store`，Session 由 `SessionData` 构造 | 只影响测试——运行时这两个包都不 import | `test/swap.test.js` 改用 `checkSessionLog` + `ArraySessionData` + `Session.fromData` |

`agent/pre-step` 的 payload 带 `modelSelection`，父类会先用它做「切模型前压缩」。本插件不读
这个字段：只有日志里的路由真正变化之后，「路由变化即失效」那条规则才会丢掉 held 摘要
（见上文 0.3.0 更新）。

## 它是怎么接进 DSH 的

Web 组合把 token **meter** 留在宿主平面，只把压缩**后端**挪进每个 agent preset：

```yaml
# dsh-web-app/cordis.patch.yml
- id: compaction-basic
  disabled: true

# dsh-web-app/presets/standard.patch.yml
- id: compaction
  name: cordis:group
  group: true
  isolate: { compaction: true, toolResultPruner: true }
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
    - id: command-compact
    - id: tool-result-pruner
```

也就是说每个 agent 的 `ctx.compaction` 来自它的 preset，并且被 isolate 隔离。本插件反过来
挂在**宿主平面**——禁用宿主平面的 `compaction-basic` 行，在那里插入自己的引擎——通过
`agent/pre-step`（事件会冒泡到根）工作：

- 它用继承来的 `compactRegion` 提交摘要，所以不需要自己是 agent 的 `ctx.compaction`；
- preset 里的引擎原样保留作为兜底：上下文溢出恢复、`/compact`，以及摘要没赶上的那些 step；
- 两者读同一个 `ctx.tokenMeter`、同一套阈值算术，并且持久的 `compaction/start` 标记会把
  它们串行化，所以同一时刻只有一次压缩在跑。

这是有意的：**接管时机，同时留一条不会出错的退路。**

### 覆盖了哪些成员

| 成员 | 处理 | 原因 |
|---|---|---|
| `static Config` | 扩展 | 增加 `background` 段 |
| `constructor` | 覆盖 | 拆分配置、读设置、注册钩子 |
| `compactIfNeeded` | 覆盖 | pressure 分支先剪枝，再优先用 held |
| `summarize` | 覆盖 | 指纹命中直接返回 held 结果 |
| `compactNow` | **不覆盖** | 它跑在 `owner: null` 下，而公开的 `compactRegion` 要求 open turn——那里没法换入 |
| `compactRegion` | 不覆盖 | 持久事务必须和官方完全一致 |

## 开发

```bash
npm install     # DSH 包钉在 0.3.0-rc.1
npm test        # 135 个用例
```

| 文件 | 钉住什么 |
|---|---|
| `test/spec.test.js` | 200k 窗口的阈值必须是 **68928** —— 阈值算术 |
| `test/swap.test.js` | 用**真实 Session** 跑完整换入、切模型这一步以及「先剪枝再换入」的顺序，断言模型调用次数不增加 |
| `test/integration.test.js` | 真实 Cordis `Context`、真实 `BasicCompactionEngine` 父类，按 Loader 的方式经 `ctx.plugin()` 激活，以及先剪枝再摘要的闸门 |
| `test/breaker.test.js` | 熔断器按摘要路由隔离 |
| `test/remote.test.js` | 客户端内联的 Remote 契约与宿主模块一致 |
| `test/settings.test.js` | 原子写、损坏文件容错、未知键保留 |
| `test/policy.test.js`、`test/held.test.js`、`test/range.test.js` | 触发闸门、失效矩阵、工具调用配对平衡的切分点，包括长回合的 `retainTokens` 兜底 |

### 为什么 DSH 包是 devDependencies

0.3 的桌面版把包放在 `resources/app.asar` 里，普通 Node 走不进去，所以测试自己装一份
钉死版本的副本。

这些副本不会污染运行中的宿主：DSH 的 profile 解析层（`dsh-app-boot` 的
`profile-resolution`）对**链接进来的插件**会逐层检查祖先 `node_modules`，在第一个
`package.json` 把该名字列进 `peerDependencies` 的位置，直接解析到**安装目录里的同一份**。
所以 peer 范围必须写对——它是解析契约，不只是版本声明。

## 排错

| 症状 | 原因 | 处理 |
|---|---|---|
| 插件页显示 bundle 不兼容 | DSH 低于 `0.3.0-rc.1` | 升级 DSH，或留在插件 `0.1.x` |
| 设置页报 `cannot get property "remote.<ns>" without inject` | 渲染进程还在跑上一版客户端 bundle | 完全退出并重开 DSH；页脚的 `build bX` 能告诉你是哪一版 |
| 改了代码没反应、也没有新日志 | profile 里是**拷贝**而不是链接 | 用 `link:`/`file:` 重装，或用 junction |
| 设置页报 `settings remote is not mounted` | `ctx.remote.$mount` 失败 | 看宿主日志里的 `settings remote unavailable` |
| `/bcompact` 回「历史太短，压缩没有意义」 | 可压缩区间不足 512 token | 多聊两轮，或读一个文件 |
| 自动路径一直不触发 | 上下文没到 `thresholdTokens × startRatio`，或区间小于 `minShadowedRatio` | 看 `skip … reason=` 那一行；记住 200k 窗口的阈值是 ~68.9k，不是 160k |
| 失败几次之后后台彻底不动了 | 该摘要路由的熔断打开 | 等 `failureCooldownMs`，或在设置页把 `maxFailures` 调大 |

## 许可

MIT