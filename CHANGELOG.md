# Changelog

## 0.6.2 — 2026-12-07

### 修复：v0.6.0 引入的回归 —— 7 条 webServer 路由全部注册失败

线上日志：

```
[dsh-approval-gate] 注册事件 API 失败 Error: cannot get property "webServer" without inject
    at Object.apply (.../src/index.mjs:881:15)
[dsh-approval-gate] 注册规则/初始化 API 失败 Error: cannot get property "webServer" without inject
[dsh-approval-gate] 注册 diff/快照 API 失败 Error: cannot get property "webServer" without inject
```

- **根因**：v0.6.0 为了「headless profile 没有 webServer 也能激活」，把 `webServer` 从 `inject` 里移除了，但代码仍在用**属性访问** `ctx.webServer`。在 cordis 里 `webServer` 由兄弟插件（`webserver` 行）提供，未在 `inject` 声明时属性访问会直接抛 `cannot get property "webServer" without inject`（不是返回 `undefined`）。于是事件 API、规则/初始化 API、diff/撤销/快照 API 三组共 7 条路由全部没注册上——审批视图、提示条、设置页「自动审批」分区因此拿不到数据。
- **修复**：改为 `const webServer = ctx.get('webServer')`（`ctx.get()` 不受 inject 限制，安全返回 `undefined`），后续复用该常量。既保住「无 webServer 的 profile 仍能激活」，又不再抛错。
- **测试**：测试桩改为忠实复刻 cordis 的 fiber 过滤——未注入服务的**属性访问抛错**、`ctx.get()` 安全返回。新增「webServer 由兄弟插件提供时 7 条路由全部注册」「headless 下插件仍激活」两个用例；用 0.6.1 源码跑会失败 3 例，修复后 11/11 通过。

## 0.6.1 — 2026-12-07

### 修复：客户端 half 可能静默不注册任何 UI

- **根因**：客户端插件 `inject` 声明的是 `['timer']`（且代码从未使用 cordis 定时器），而唯一真正依赖的 `slots` 服务却是用 `ctx.get('slots')` 现取的。若本插件在 `ui-renderer` 注册 `slots` 之前被激活，`ctx.get('slots')` 返回 `undefined`，`apply` 直接 `return` —— 提示条、审批视图、设置分区一个都不出现，控制台也没有任何报错。
- **修复**：`inject` 改为 `['slots']`，让 cordis 等 `slots` 就绪后再 `apply`；读取同时兼容 `ctx.slots` 与 `ctx.get('slots')`。
- 新增 `test/client.smoke.mjs`：在 Node 里用桩求值浏览器 bundle，校验模块导出形状、`inject` 声明以及三处 slot 的真实注册；`npm test` 一并执行。

## 0.6.0 — 2026-12-07

### 修复：DSH 0.2 及以上门禁从不放行

- **根因**：`approval/request` 监听器把 `session.events` 传给 `permissionPresets.current()`。DSH 0.1 起 `Session` 不再有 `events` getter，且 `current()` 只接受 `Session` 对象；抛出的 `TypeError` 被 `catch` 吞掉后一律 `next()`，门禁从不自动放行，也不会转人工裁决，表现为「选了自动审批预设也没反应」。
- **修复**：新增 `resolvePresetName()` —— 先按 0.1+ 签名 `current(session)` 调用，失败再回退 0.0.x 的 `current(events)`。
- **修复**：新增 `sessionEvents()` 兼容读取会话事件（`snapshotEvents()` → 旧 `events`），用于 `callId` 回溯工具参数（diff 快照的真实路径）。
- **修复**：新增 `sessionCwd()` 兼容读取工作目录（`session.cwd` → `session.header.cwd`），相对路径快照解析不再退化为进程 cwd。
- **修复**：`inject` 去掉 `agentDefaultModel` 与 `webServer`。它们本就按需取用（`ctx.get` / 存在性判断），写进 `inject` 会让缺少该服务的 profile（如 headless 没有 `webServer`）整插件不激活，门禁静默失效。DSH 中缺失服务返回 `undefined`，按需判断是安全的。

### 文档

- README / GUIDE（中英）补充「版本兼容」章节：0.1 起的三处破坏性变更对照表、`approval: ask` 前置条件说明。
- 明确记录：`approval: never` 时 DSH 在派发 `approval/request` 之前就返回 `rejected`，任何门禁插件都不会被调用。

### 测试

- 新增 `test/gate.smoke.mjs`（无第三方依赖）：用最小 ctx 桩挂载插件并直接触发 `approval/request`，覆盖预设识别、白名单放行、Flash `SAFE`、硬类别转人工、DENY、Flash 失败 fail-safe、0.0.x 旧签名回退、预设一键初始化（含 `presets` 表内缩进与幂等）。
- `npm test` 现在同时跑语法检查与冒烟测试。

## 0.5.2

- 修复：bash 只读命令不再产生假快照（写特征精确化 + 设备/空内容过滤 + UI 文件级可点击）。

## 0.5.0

- 新增：文件改动 diff 对比与一键撤销、会话级快照管理。

## 0.4.x

- 新增：人工审查 UI（自动放行提示条 + 审批历史视图）。
- 新增：设置页规则管理（黑白名单、阈值、超时、一键初始化）。

## 0.3.0

- 新增：中立类别确认制学习 + Flash 第三方同类验证。

## 0.2.0

- 新增：多级判定管道（DENY → 白名单 → Flash → 学习）。

## 0.1.0

- 首个版本：Flash 风险预判自动审批（fail-safe）。
