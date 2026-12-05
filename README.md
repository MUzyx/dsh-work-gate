# dsh-work-gate

**简体中文** · [English](README.en.md)

一个 [DSH](https://github.com/deepseek-ai/deepseek-harness) 插件，专门拦一种情况：agent 明明在独自干一整件事，却不肯派出去。

你应该见过这个场面。它读了十几个文件、搜了七八轮、跑了几条命令，然后开始一个一个手工改文件。改到第五第六个的时候你才发现，这活本来就该派个子代理去干，或者一开始就该问你一句。

这个插件就在那一刻把它按住。它不提醒，直接拒掉那次工具调用，让 agent 自己解释一句。

---

## 两条规则

下面引用的报错原文是英文（仓库版就这么输出）。本机自用那份我换成了中文，逻辑完全一样，只有文案不同。

两条都挂在 `tools/pre-execute` 上。这是 DSH 里唯一一个能在工具真正跑起来之前说不的地方。

### 一、改的文件太多

这一轮里它已经用 `write` 或 `edit` 碰过超过 `threshold` 个不同的文件，现在又要写。

改五个文件已经不是「顺手修一下」了，那是完整的一件事。这时候拦一下，让它要么换手，要么解释为什么这件事非得自己做。

```
This turn has already touched 6 distinct files. That is a task, not a one-line change.
Hand it to a subagent, or say why it has to be you. (Cleared — the next call goes through.)
```

### 二、查了半天还不动手派活

这一轮工具调用超过 `longRunCalls` 次，其中一次都没派过子代理，现在又要开始写。

「研究了二十轮，最后一咬牙自己干了」—— 就是这个模式。活都摸清了，其实是该交出去的时候。

```
This turn has made 21 tool calls and never delegated. You are about to start editing,
which usually means this is a whole task rather than a small fix.
Consider handing it to a subagent first. (Call again if it really is yours — this only fires once.)
```

两条规则每个用户回合各最多触发一次，触发完立刻清零。想硬闯也拦不住，代价就是多调一次工具。

**它就是个减速带。想硬闯拦不住，撞上去就是慢一拍。**

## 它故意不管的

| 工具 | 为什么不管 |
| --- | --- |
| `run_code` | PTC 模式下所有工具调用都从这里走，算进去等于对一切开火 |
| `subagent` / `subagent_fork` / `send_message` | 派活正是希望它做的事，一见到就把这一轮标成「它知道怎么交出去」 |
| shell / read / search | 读状态不算建东西，只有 `write` 和 `edit` 才计入文件数 |

## 装法

```bash
npm install dsh-work-gate
```

在 DSH profile 里启用这个 bundle。包自带 `cordis.patch.yml`，走插件管理器装完就行。

npm 上的版本可能比仓库旧，以 [GitHub 仓库](https://github.com/MUzyx/dsh-work-gate) 为准。

手工装（本仓库自己就是这么跑的）：把目录拷进 `~/.dsh/profiles/<profile>/node_modules/dsh-work-gate`，在 `dependencies` 里加 `"dsh-work-gate": "0.4.1"`，在 `dsh.profile.bundles` 末尾追加 `"dsh-work-gate"`，重启 DSH。

## 调参

默认值是按「一半聊天、一半随手小改」这种用法调的：

```yaml
- insert:
    - id: work-gate
      name: dsh-work-gate
      config:
        threshold: 5        # 一轮改到第几个不同文件时拦
        longRunCalls: 20    # 调多少次工具还没派活、又要写，就拦
        enabled: true
        logPath: "~/.dsh/state/work-gate.log"
```

几个常见的调法：

- 你**完全**不能接受一轮改超过两三个文件：`threshold` 降到 3。代价是正常重构也会被拦一下。
- 你的活常年是「长时间只读调研 + 最后写一处」：`longRunCalls` 提到 30 到 40。
- `enabled: false` 可以让它留着但休眠。它照样会写一行 `apply` 日志，方便你确认它加载了。

## 怎么确认它在干活

每发生一件事，它就往 `logPath`（默认 `~/.dsh/state/work-gate.log`）追加一行：

```
2026-12-05T01:45:47.540Z apply: threshold=5 longRunCalls=20 enabled=true
2026-12-05T01:46:44.776Z pre-execute: name=write agent=ok
2026-12-05T01:46:44.812Z count: 3 key=.../wgv3-3.txt
2026-12-05T01:46:44.827Z DENY multi-file: size=6
```

只看到 `apply` 那行、没有 `pre-execute`，说明插件加载了但还没被碰过。写个文件再看，就有了。

## 它是怎么被逼出来的

这一段大概是想做同类插件的人最该看的。让插件看见工具调用这件事，我试了三次，前两次都失败，而且失败的样子从文档里完全看不出来。

### 第一次：去读 `agent.session.events`

最直觉的路子。session 对象手里总该有它自己那份事件日志吧，直接在上面数就行。

**它没有这个属性。** 翻 `@deepseek-ai/dsh-session/lib/index.js`，`Session` 类真正露出来的是 `log`、`header`、`eventsSnapshot`、`firstLiveSeq`，加上 `get surface()`、`get id()`、`get seq()` 这几个 getter。没有 `events`。

读出来是 `undefined`，`Array.isArray(undefined)` 是 false，钩子每次都一声不响地穿透过去。插件看起来装好了，什么都没写、什么都没拦。

那些以前的访问器（`snapshotEvents`、`ownEvents()`、`eventAt(seq)`）现在全标着 `@deprecated`。

**这里的教训是**：字段静默变成 undefined，比直接报错难查得多。钩子第一次跑的时候就得打一行日志，不然你永远不知道它到底跑起来了没有。

### 第二次：在 `tools/post-execute` 里记账

抄 `@deepseek-ai/dsh-repeat-tool-reminder` 的做法。自己维护一个 `WeakMap<Agent, Chain>`，在 `tools/post-execute` 加一，`agent/pre-step` 收到用户消息时清空。

对着一套 mock 管线跑了 12 条单测，全绿。上线之后一次都没触发。

**原因是 PTC 下内层工具调用走的是执行器的 `prepare()` 那条路，post-execute 那侧看到的根本不是同一份东西。** 这算 bug 还是设计我说不准，但效果是一样的：对一个必须在调用前动手的闸门来说，事后记账靠不住。

### 第三次：全部塞进 `tools/pre-execute`

不再指望什么单独的记账钩子，干脆在闸门里面自己数：

- 每来一次工具调用，计数器加一
- 每次 `write` / `edit`，把归一化后的路径塞进一个集合
- 在同一个 handler 里、return 之前判阈值

现在的实现就是这个。它跑起来了，写日志了，也真的拦住过。

挂点长这样：

```js
// @deepseek-ai/dsh-tools/lib/pipeline.js
waterfall(carrier, "tools/pre-execute", exec, () => Promise.resolve({ kind: "allow" }));
// 拒绝结果在几行之后物化
```

`tools/pre-execute` 的签名是 `(exec, next)`，`exec` 里面是 `{ agent, name, arguments }`。返回 `{ kind: "deny", reason: "..." }` 就是否决，调 `next()` 就是放行。

### 另外两个小坑，各花了我半小时

- **`export const name` 少不了。** 只写 `export function apply(ctx, config)` 的模块会被静默跳过，压根不加载。这个名字还必须和 `cordis.patch.yml` 里的 `name:` 一字不差。插件「装上了但没反应」的话，先查这个。
- **`cordis.patch.yml` 会盖掉代码里的默认值。** `index.js` 里写 `const threshold = ... : 5` 没用，只要 patch 文件里钉着 `threshold: 3`，就是文件赢。两边都得改。

## 开销

每次工具调用做一次判断。除了拦下来那次要写一行日志，没有别的 IO。代码四千字节，零运行时依赖。被拦的代价是多一次往返，那本来就是它的目的。

## 它做不到的事

- 它判断不出一件事「该不该」派出去，只能判断这个形状像不像。判错了，代价就是多调一次工具。
- 它救不了把活干砸的 agent，只能在改到第六个文件之前逼它说句话。
- 它按 agent 隔离。子代理有自己的计数器，子代理干自己那份活不会被主会话的状态拦住。

## 许可证

MIT
