/**
 * dsh-approval-gate 冒烟测试（无外部依赖，node test/gate.smoke.mjs）
 *
 * 用最小 ctx 桩把插件挂起来，直接触发 `approval/request` 瀑布监听器，
 * 校验 DSH >= 0.1 的会话 / 权限预设 API（`permissionPresets.current(session)`、
 * `session.snapshotEvents()`、`session.header.cwd`）下门禁是否真的放行/转人工。
 *
 * 这些断言正是 DSH 0.0.x -> 0.1+ 迁移中失效的部分：旧代码把 `session.events`
 * 传给 `current()`，0.1+ 的 `current()` 只接受 Session，抛错后被 `catch` 吞掉
 * 并一律 `next()`，于是门禁从不放行。
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-approval-gate-test-'))
process.env.DSH_HOME = DSH_HOME

// 模拟真实 profile 的 cordis.patch.yml（DSH 0.2 的预设表形状），初始不含 auto-approve
import { mkdirSync } from 'node:fs'
mkdirSync(join(DSH_HOME, 'profiles', 'web'), { recursive: true })
const PROFILE_PATCH = join(DSH_HOME, 'profiles', 'web', 'cordis.patch.yml')
writeFileSync(
  PROFILE_PATCH,
  [
    '- id: permission',
    "  name: '@deepseek-ai/dsh-permission-presets'",
    '  config:',
    '    presets:',
    '      read-only:',
    '        sandbox: read-only',
    '        approval: ask',
    '      workspace-write:',
    '        sandbox: workspace-write',
    '        approval: ask',
    '    defaultPreset: workspace-write',
    '',
  ].join('\n'),
  'utf8',
)

const { default: plugin } = await import('../src/index.mjs')

/** DSH >= 0.1 的 Session 形状：id / header.cwd / snapshotEvents()，没有 .events 也没有 .cwd */
class FakeSession {
  constructor(id, cwd, events, preset) {
    this.id = id
    this.header = { cwd }
    this._events = events
    this._preset = preset
  }
  snapshotEvents() {
    return this._events
  }
  ownEvents() {
    return this._events
  }
}

function makeCtx({ session, flashReply = 'SAFE', legacyPresets = false, webServer = null }) {
  const listeners = new Map()
  const services = {
    // 0.1+：current(session) 收 Session；0.0.x：current(events) 收事件数组
    permissionPresets: {
      current(arg) {
        if (legacyPresets) {
          if (!Array.isArray(arg)) throw new TypeError('legacy presets: expected event array')
          return session._preset
        }
        if (!(arg instanceof FakeSession)) throw new TypeError('permission: presets are not ready; unknown session')
        return session._preset
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-flash' }) },
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: flashReply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    timer: {},
    webServer,
  }
  const pendingInjects = []
  const ctx = {
    services,
    routes: webServer ? webServer.routes : null,
    on(name, fn, opts) {
      listeners.set(name, { fn, opts })
    },
    effect(fn) {
      const dispose = fn()
      return dispose
    },
    get(name) {
      return services[name]
    },
    timeout(ms) {
      return new Promise((resolve) => setTimeout(() => resolve('timeout'), ms))
    },
    /**
     * 复刻 cordis 的 ctx.inject(deps, cb)：依赖就绪才回调，并给回调一个
     * 「已注入这些依赖」的子 ctx（属性可访问）；未就绪则挂起，等测试显式 flush。
     */
    inject(deps, callback) {
      const run = () => callback(childCtx(deps))
      if (deps.every((d) => services[d] != null)) {
        run()
        return () => {}
      }
      pendingInjects.push({ deps, run })
      return () => {}
    },
    /** 测试用：模拟依赖稍后就绪（如 webserver 行在本插件之后激活） */
    flushInjects() {
      for (let i = pendingInjects.length - 1; i >= 0; i--) {
        const item = pendingInjects[i]
        if (item.deps.every((d) => services[d] != null)) {
          pendingInjects.splice(i, 1)
          item.run()
        }
      }
    },
    logger: { warn() {}, info() {}, error() {} },
  }
  /** 注入依赖后的子 ctx：deps 里的服务可属性访问，其余同父 ctx */
  const childCtx = (deps) => {
    const child = {
      on: ctx.on,
      effect: ctx.effect,
      get: ctx.get,
      inject: ctx.inject,
      timeout: ctx.timeout,
      logger: ctx.logger,
    }
    for (const key of deps) Object.defineProperty(child, key, { get: () => services[key], configurable: true })
    return child
  }
  // 忠实复刻 cordis 的 fiber 过滤：*注入*的服务才能用属性访问（ctx.llm / ctx.permissionPresets），
  // 未注入的服务走属性访问会抛 `cannot get property "X" without inject`；ctx.get() 始终安全。
  // v0.6.0 正是因为假 ctx 不做这个限制，才漏掉了 ctx.webServer 抛错导致路由全挂的回归。
  const injected = new Set(plugin.inject || [])
  for (const key of Object.keys(services)) {
    if (injected.has(key)) {
      Object.defineProperty(ctx, key, { get: () => services[key], configurable: true })
    } else {
      Object.defineProperty(ctx, key, {
        get() {
          throw new Error(`cannot get property "${key}" without inject`)
        },
        configurable: true,
      })
    }
  }
  return { ctx, listeners }
}

function readEvents() {
  const p = join(DSH_HOME, 'auto-approve', 'events.jsonl')
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
}

/** 最小 webServer 桩：只负责收集 route handler */
function fakeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  }
}

/** 最小 res 桩：记录状态码与响应体 */
function makeRes() {
  const res = {
    status: 0,
    body: '',
    writeHead(code) {
      res.status = code
      return res
    },
    end(body) {
      res.body = body == null ? '' : String(body)
      return res
    },
  }
  return res
}

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  ✓ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  ✗ ${name}\n    ${error && error.message}`)
  }
}

const cwd = process.cwd()
const toolCall = {
  type: 'tool/call',
  data: { callId: 'call-1', name: 'edit', arguments: JSON.stringify({ file_path: join(cwd, 'demo.txt') }) },
}
const targetFile = join(cwd, 'demo.txt')
writeFileSync(targetFile, 'before line\n', 'utf8')

/** 触发一次审批；next 默认模拟「没有其他 answerer」→ unavailable */
async function fire(handler, { reason, toolName = 'pwsh', callId = 'call-1', next = async () => 'unavailable', signal } = {}) {
  const req = { agent: { session: currentSession }, toolName, reason, callId, signal }
  return handler(req, next)
}

let currentSession = null

console.log(`\nDSH_HOME=${DSH_HOME}\n`)

console.log('[1] DSH >= 0.1：permissionPresets.current(session)')
await test('自动审批预设被识别，白名单 workspace-write 自动放行', async () => {
  currentSession = new FakeSession('s-1', cwd, [toolCall], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession })
  plugin.apply(ctx)
  const handler = listeners.get('approval/request')
  assert.ok(handler, 'approval/request 监听器未注册')
  const outcome = await fire(handler.fn, { reason: 'escalate sandbox to workspace-write: 写入工作区文件 demo.txt' })
  assert.equal(outcome, 'allowed-once', '门禁未自动放行（DSH 0.1+ 的 preset API 未被正确调用）')
  const ev = readEvents().at(-1)
  assert.equal(ev.kind, 'auto')
  assert.equal(ev.verdict, 'rule')
  assert.ok(ev.files.includes(targetFile), 'callId 回溯未取到结构化 file_path')
})

await test('命中 allowRules 时完全不调用 flash（白名单是确定性的，不经模型）', async () => {
  currentSession = new FakeSession('s-1b', cwd, [], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession })
  let flashCalls = 0
  const original = ctx.services.llm
  ctx.services.llm = {
    stream(options) {
      flashCalls++
      return original.stream(options)
    },
  }
  plugin.apply(ctx)
  // allowRules 默认第一条是 { mode: 'workspace-write' }
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to workspace-write: 写入工作区文件 demo.txt',
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(readEvents().at(-1).verdict, 'rule')
  assert.equal(flashCalls, 0, `命中白名单时不应调用 flash，实际调用 ${flashCalls} 次`)
})
await test('非 auto-approve 预设一律交给下游', async () => {
  currentSession = new FakeSession('s-2', cwd, [], 'workspace-write')
  const { ctx, listeners } = makeCtx({ session: currentSession })
  plugin.apply(ctx)
  let nextCalls = 0
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to workspace-write: x',
    next: async () => {
      nextCalls++
      return 'unavailable'
    },
  })
  assert.equal(outcome, 'unavailable')
  assert.equal(nextCalls, 1)
})

console.log('\n[2] flash 判定路径')
await test('flash 判 SAFE → 自动放行', async () => {
  currentSession = new FakeSession('s-3', cwd, [], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession, flashReply: 'SAFE' })
  plugin.apply(ctx)
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to danger-full-access: 读取个人目录下的项目配置',
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(readEvents().at(-1).verdict, 'flash-safe')
})

await test('硬风险类别转人工（不自动放行）', async () => {
  currentSession = new FakeSession('s-4', cwd, [], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession, flashReply: 'RISKY:deletion' })
  plugin.apply(ctx)
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to danger-full-access: 清理构建产物',
  })
  assert.equal(outcome, 'unavailable')
  const ev = readEvents().at(-1)
  assert.equal(ev.kind, 'manual-pending')
  assert.equal(ev.path, 'hard-category')
})

await test('DENY 危险词转人工', async () => {
  currentSession = new FakeSession('s-5', cwd, [], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession })
  plugin.apply(ctx)
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to danger-full-access: rm -rf 整个目录',
  })
  assert.equal(outcome, 'unavailable')
  assert.equal(readEvents().at(-1).path, 'deny')
})

console.log('\n[3] flash 失败 fail-safe')
await test('flash 抛错 ×2 → 转人工（绝不自动放行）', async () => {
  currentSession = new FakeSession('s-6', cwd, [], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession })
  ctx.services.llm = {
    async *stream() {
      throw new Error('boom')
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  ctx.services.agentDefaultModel = undefined
  plugin.apply(ctx)
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to danger-full-access: 未知操作',
  })
  assert.equal(outcome, 'unavailable')

  // 失败原因必须落到审计日志里：带 provider/model 路由 + 原始错误，
  // 否则线上排查只能人肉翻终端（实际踩过的诊断盲点）。
  const auditText = readFileSync(join(DSH_HOME, 'auto-approve', 'audit.log'), 'utf8')
  const failedLine = auditText.split('\n').filter((l) => l.includes('FAILED')).at(-1) || ''
  assert.match(failedLine, /FAILED/, '未记录 FAILED 审计行')
  assert.match(failedLine, /flash\(deepseek-official\/deepseek-v4-flash\)/, '失败原因缺少 provider/model 路由')
  assert.match(failedLine, /boom/, '失败原因缺少原始错误信息')
})

console.log('\n[4] 向后兼容 DSH 0.0.x')
await test('legacy current(events) 仍可用', async () => {
  currentSession = new FakeSession('s-7', cwd, [toolCall], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession, legacyPresets: true })
  plugin.apply(ctx)
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to workspace-write: 写入工作区文件 demo.txt',
  })
  assert.equal(outcome, 'allowed-once')
})

console.log('\n[5] 一键初始化权限预设（DSH 0.2 预设表格式）')
await test('写入 auto-approve 预设且缩进落在 presets 表内', async () => {
  currentSession = new FakeSession('s-8', cwd, [], 'auto-approve')
  const ws = fakeWebServer()
  const { ctx } = makeCtx({ session: currentSession, webServer: ws })
  plugin.apply(ctx)

  const before = makeRes()
  await ws.routes.get('/api/auto-approve/setup')({ method: 'GET', url: '/api/auto-approve/setup' }, before)
  assert.equal(JSON.parse(before.body).configured, false, '初始态不应被判定为已配置')

  const res = makeRes()
  await ws.routes.get('/api/auto-approve/setup')({ method: 'POST', url: '/api/auto-approve/setup' }, res)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.status, 'added-preset')

  const yml = readFileSync(PROFILE_PATCH, 'utf8')
  assert.match(yml, /^ {6}auto-approve:$/m, 'auto-approve 未落在 presets 表内')
  assert.match(yml, /^ {8}sandbox: workspace-write$/m)
  assert.match(yml, /^ {8}approval: ask$/m, 'auto-approve 必须 approval: ask，否则 DSH 不派发审批请求')
  assert.match(yml, /^ {4}defaultPreset: workspace-write$/m, '插入破坏了 defaultPreset 缩进')

  // 幂等：第二次不应重复插入
  const again = makeRes()
  await ws.routes.get('/api/auto-approve/setup')({ method: 'POST', url: '/api/auto-approve/setup' }, again)
  assert.equal(JSON.parse(again.body).status, 'already')
  assert.equal((readFileSync(PROFILE_PATCH, 'utf8').match(/auto-approve:/g) || []).length, 1)
})

await test('无 permission 条目时追加完整预设块', async () => {
  currentSession = new FakeSession('s-9', cwd, [], 'auto-approve')
  const ws = fakeWebServer()
  const { ctx } = makeCtx({ session: currentSession, webServer: ws })
  plugin.apply(ctx)

  writeFileSync(PROFILE_PATCH, '# 只有注释，没有 permission 条目\n', 'utf8')
  const res = makeRes()
  await ws.routes.get('/api/auto-approve/setup')({ method: 'POST', url: '/api/auto-approve/setup' }, res)
  assert.equal(JSON.parse(res.body).status, 'added-entry')

  const yml = readFileSync(PROFILE_PATCH, 'utf8')
  assert.match(yml, /^- id: permission$/m)
  assert.match(yml, /^ {6}auto-approve:$/m)
  assert.match(yml, /^ {8}approval: ask$/m)
  for (const preset of ['read-only', 'workspace-write', 'danger-full-access', 'auto-approve']) {
    assert.match(yml, new RegExp('^ {6}' + preset + ':$', 'm'), `缺少预设 ${preset}`)
  }
})

console.log('\n[6] webServer 路由注册')
await test('webServer 由兄弟插件提供时 7 条路由全部注册', async () => {
  currentSession = new FakeSession('s-10', cwd, [], 'auto-approve')
  const ws = fakeWebServer()
  const { ctx } = makeCtx({ session: currentSession, webServer: ws })
  plugin.apply(ctx)
  const expected = [
    '/api/auto-approve/events',
    '/api/auto-approve/rules',
    '/api/auto-approve/setup',
    '/api/auto-approve/diff',
    '/api/auto-approve/revert',
    '/api/auto-approve/snapshots-stats',
    '/api/auto-approve/snapshots-clear',
  ]
  for (const path of expected) assert.ok(ws.routes.has(path), `路由未注册: ${path}`)
})

await test('headless（无 webServer）时插件仍激活、审批监听器照常注册、不抛错', async () => {
  currentSession = new FakeSession('s-11', cwd, [], 'auto-approve')
  const { ctx, listeners } = makeCtx({ session: currentSession })
  plugin.apply(ctx)
  assert.ok(listeners.has('approval/request'), '无 webServer 时 approval/request 监听器仍应注册')
})

await test('webServer 后到（激活顺序）时路由仍会补注册', async () => {
  currentSession = new FakeSession('s-12', cwd, [], 'auto-approve')
  // 插件先激活，此刻 webServer 还没就绪
  const { ctx } = makeCtx({ session: currentSession })
  plugin.apply(ctx)
  assert.equal(ctx.routes, null, '未就绪时不应有路由容器')

  // webserver 行稍后才提供 webServer（线上就是这个顺序，v0.6.2 因此报 "not found"）
  const ws = fakeWebServer()
  ctx.services.webServer = ws
  ctx.flushInjects()

  for (const path of [
    '/api/auto-approve/events',
    '/api/auto-approve/rules',
    '/api/auto-approve/setup',
    '/api/auto-approve/diff',
    '/api/auto-approve/revert',
    '/api/auto-approve/snapshots-stats',
    '/api/auto-approve/snapshots-clear',
  ]) {
    assert.ok(ws.routes.has(path), `webServer 后到时未补注册路由: ${path}`)
  }
})


await test('flash 调用不传 reasoningEffort（否则部分 provider 直接拒绝）', async () => {
  currentSession = new FakeSession('s-13', cwd, [], 'auto-approve')
  const seen = []
  const { ctx, listeners } = makeCtx({ session: currentSession })
  const original = ctx.services.llm
  ctx.services.llm = {
    stream(options) {
      seen.push(options)
      return original.stream(options)
    },
  }
  plugin.apply(ctx)
  const outcome = await fire(listeners.get('approval/request').fn, {
    reason: 'escalate sandbox to danger-full-access: 读取个人目录下的项目配置',
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(seen.length, 1, '应恰好调用一次 flash')
  assert.ok(!('reasoningEffort' in seen[0]), `不应传 reasoningEffort，实际: ${JSON.stringify(seen[0].reasoningEffort)}`)
})
const failed = results.filter((r) => !r.ok)
rmSync(targetFile, { force: true })
rmSync(DSH_HOME, { recursive: true, force: true })

console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exit(1)




