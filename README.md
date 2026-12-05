# dsh-work-gate

**简体中文** · [English](README.en.md)

[English](README.md) · **简体中文**

一个 [DSH](https://github.com/deepseek-ai/deepseek-harness) 插件：当 agent 明显在「自己硬干一整件事」而不是派活时，拦下写入。

如果见过 agent 连读十二个文件、跑六次搜索、然后开始一个一个手工改 —— 这个闸门就是为那个场景写的。它不唠叨，直接拒掉工具调用，让 agent 自己解释。

---

## 它做什么

两条判据，都塞在 `tools/pre-execute` 里 —— 这是 DSH 里唯一能在调用真正执行前否决它的挂点。

### 一、多文件

本轮已经通过 `write` / `edit` 碰过超过 `threshold` 个**不同文件**。

一轮改五个文件，那不是修一处，那是一件事。闸门拒绝这次调用。

> 本轮已经碰过 6 个不同文件了。这已经不是「改一处」，是一件事。
> 换个手，或者在回复里说明为什么必须自己做。（已清零，再调一次就放行。）

### 二、长链条

本轮工具调用超过 `longRunCalls` 次、**一次没派过子代理**，现在又要动手写。

「查了十五轮，然后自己干了」—— 这正是闸门要打断的行为模式。

> 这一轮已经调了 21 次工具、一次没派过子代理，现在要动手改了。
> 这多半不是「改一处」，是一条完整的活 —— 停下来想一下是不是该派出去。
> （如果确实是自己的活，再调一次就放行，这个只触发一次。）

两条判据**每个用户回合各最多触发一次**，触发后立刻清零。想强行绕过，成本就是多一次调用。它是减速带，不是墙。

## 它故意不管的东西

| 工具 | 原因 |
| --- | --- |
| `run_code` | 它是 PTC 的传输层，不是施工步骤。算进去会让闸门对一切开火。 |
| `subagent` / `subagent_fork` / `send_message` | 派活是期望行为。见到其中之一，就把本轮标记为「这个 agent 知道怎么交出去」。 |
| shell / read / search | 读状态不是建状态。只有 `write` 与 `edit` 计入文件数。 |

## 安装

```bash
npm install dsh-work-gate
```

然后在 DSH profile 里启用这个 bundle。包自带 `cordis.patch.yml`，走插件管理器装完即可。

手工安装（本仓库就是这么开发的）：把目录拷到 `~/.dsh/profiles/<profile>/node_modules/dsh-work-gate`，在 `dependencies` 加 `"dsh-work-gate": "0.4.1"`，在 `dsh.profile.bundles` 末尾追加 `"dsh-work-gate"`，然后重启 DSH。

## 配置

默认值按「一半聊天、一半随手小改」的工作流调过：

```yaml
- insert:
    - id: work-gate
      name: dsh-work-gate
      config:
        threshold: 5        # 一轮改到第几个不同文件就拦
        longRunCalls: 20    # 调多少次工具还没派活，又要动手写就拦
        enabled: true
        logPath: "~/.dsh/state/work-gate.log"
```

**调参建议**

- 如果**从来**不希望 agent 一轮改超过两三个文件，把 `threshold` 降到 3。代价是正常的重构也会被拦。
- 如果你的活常年是「长时间只读调研 + 最后写一处」，把 `longRunCalls` 提到 30–40。
- `enabled: false` 可以保留插件但让它休眠。它仍然会写 `apply` 那行日志，方便确认它加载了。

## 验证是否生效

插件每发生一件事就往 `logPath`（默认 `~/.dsh/state/work-gate.log`）追加一行：

```
2026-12-05T01:45:47.540Z apply: threshold=5 longRunCalls=20 enabled=true
2026-12-05T01:46:44.776Z pre-execute: name=write agent=ok
2026-12-05T01:46:44.812Z count: 3 key=.../wgv3-3.txt
2026-12-05T01:46:44.827Z DENY multi-file: size=6
```

只看到 `apply` 行、没有 `pre-execute` 行，说明插件加载了但还没被触发 —— 这是正常的。写一个文件再看。

## 它是怎么做出来的，以及两条走不通的路

这一段是做同类插件的人最该看的。让 DSH 插件感知工具调用试了三次，前两次失败的原因从文档里看不出来。

### ❌ 第一次：读 `agent.session.events`

最直觉的想法 —— session 对象总该有它自己的事件日志，直接在它上面计数。

**它不存在。** `@deepseek-ai/dsh-session/lib/index.js` 里 `Session` 类暴露的是 `log`、`header`、`eventsSnapshot`、`firstLiveSeq`、`get surface()`、`get id()`、`get seq()` —— 没有 `events` 属性。读出来是 `undefined`，`Array.isArray(undefined)` 为 false，钩子每次静默穿透。插件看起来装好了，不写日志、不拦任何东西。

历史上的访问器（`snapshotEvents`、`ownEvents()`、`eventAt(seq)`）全标了 `@deprecated`。

**教训：** 字段静默为 undefined 比直接报错更糟。钩子第一次跑的时候就得打一行日志，否则永远不知道它到底跑没跑。

### ❌ 第二次：在 `tools/post-execute` 里记账

抄 `@deepseek-ai/dsh-repeat-tool-reminder` —— 维护 `WeakMap<Agent, Chain>`，在 `tools/post-execute` 里加一，`agent/pre-step` 收到用户消息时清空。

对着 mock 的管线跑了 12 条单测，全过。上线一次没触发。

**PTC 下内层工具调用走的是执行器的 `prepare()` 路径，post-execute 那侧看到的不是同一回事。** 不管这是 bug 还是设计，效果一样：对一个必须在调用前动手的闸门来说，事后记账不可靠。

### ✅ 第三次：全塞进 `tools/pre-execute`

不再依赖单独的记账钩子，在闸门自己里数：

- 每一次工具调用都把计数器加一
- 每一次 `write`/`edit` 都把归一化后的路径塞进集合
- 在同一个 handler 里、return 之前判阈值

这就是现在的实现。它跑起来了，写了日志，也确实拦住了。

参考一下挂点：

```js
// @deepseek-ai/dsh-tools/lib/pipeline.js
waterfall(carrier, "tools/pre-execute", exec, () => Promise.resolve({ kind: "allow" }));
// 拒绝结果在几行之后物化
```

`tools/pre-execute` 的签名是 `(exec, next)`，`exec` 里有 `{ agent, name, arguments }`。返回 `{ kind: "deny", reason: "..." }` 是否决，调 `next()` 是放行。

### 另外两个费了点时间的小坑

- **`export const name` 是必须的。** 只有 `export function apply(ctx, config)` 的模块会被静默跳过，不加载。名字必须和 `cordis.patch.yml` 里的 `name:` 一致。如果插件「装了但没跑」，先查这个。
- **`cordis.patch.yml` 会盖掉代码里的默认值。** `index.js` 里写 `const threshold = ... : 5` 没用，只要 patch 文件里钉着 `threshold: 3`。文件赢。两边都得改。

## 开销

每次工具调用一次判断，除决策触发时一次 `appendFileSync` 外无 I/O。4,000 字节代码，零运行时依赖。拒绝消息的代价是多一次往返 —— 那正是它的目的。

## 局限

- 它判断不出一个任务「应不应该」派出去，只能判断这个模式像不像。误判的代价是多一次工具调用。
- 它不能阻止 agent 把活干砸，只能在改到第六个文件之前逼它自我交代一句。
- 它是按 agent 隔离的。子代理有自己的计数器，子代理干它被分配的活不会被父会话的状态拦住。

## 许可证

MIT
