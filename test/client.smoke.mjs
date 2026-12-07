/**
 * dsh-approval-gate 客户端冒烟测试（node test/client.smoke.mjs）
 *
 * client.js 是浏览器 bundle（window.__ModuleLoader__.load + factory(require)），
 * 这里用最小桩在 Node 里把它求值，校验：
 *   1. 模块导出形状（default / apply / inject）符合 DSH 客户端插件约定；
 *   2. inject 声明了 slots —— 否则可能在 slots 就绪前 apply 并静默 return，
 *      三处 UI 一个都不注册也不报错（v0.6.1 修的静默失效）；
 *   3. apply 真的注册了提示条 / 审批视图 / 设置分区三处 slot。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

// ---- 浏览器桩 ----
let registration = null
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      registration = entry
    },
  },
}

// ---- React 桩：factory 只定义组件，不渲染 ----
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useRef: (v) => ({ current: v }),
  useEffect: () => {},
}

// ---- document 桩：apply 会插入 <style> ----
const head = { appendChild: () => {}, removeChild: () => {} }
globalThis.document = {
  createElement: () => ({ setAttribute() {}, dataset: {}, textContent: '', remove() {} }),
  head,
  querySelector: () => null,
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

// 求值 bundle：它调用 window.__ModuleLoader__.load({ id, factory })
new Function(source)()

console.log('\n[client] 模块形状与 slot 注册')

await test('bundle 通过 __ModuleLoader__.load 注册自身', () => {
  assert.ok(registration, '未调用 window.__ModuleLoader__.load')
  assert.equal(registration.id, 'dsh-approval-gate')
  assert.equal(typeof registration.factory, 'function')
})

const mod = registration
  ? registration.factory((id) => {
      if (id === 'react') return React
      throw new Error('意外的 require: ' + id)
    })
  : null

await test('导出 default / apply / inject（DSH 客户端插件约定）', () => {
  assert.ok(mod, 'factory 未返回模块')
  assert.equal(typeof mod.default, 'object')
  assert.equal(typeof mod.apply, 'function')
  assert.ok(Array.isArray(mod.inject))
  assert.equal(mod.default.apply, mod.apply)
  assert.deepEqual(mod.default.inject, mod.inject)
})

await test("inject 声明了 slots（避免 slots 未就绪时静默不注册）", () => {
  assert.deepEqual(mod.inject, ['slots'], `实际 inject = ${JSON.stringify(mod.inject)}`)
})

await test('apply 注册提示条 / 审批视图 / 设置分区三处 slot', async () => {
  const registrations = []
  const declarations = []
  const slots = {
    inject(name, callback) {
      declarations.push(name)
      callback()
      return () => {}
    },
    register(options, component) {
      registrations.push(options)
      assert.equal(typeof component, 'function', 'slot 组件必须是函数')
      return () => {}
    },
  }
  const ctx = {
    slots,
    get: (name) => (name === 'slots' ? slots : undefined),
    effect: (fn) => fn(),
  }

  await mod.apply(ctx)

  assert.deepEqual(declarations.slice().sort(), [
    'conversation.input.dock',
    'conversation.view',
    'settings.section',
  ])
  assert.equal(registrations.length, 3)
  assert.deepEqual(
    registrations.map((r) => r.id).sort(),
    ['dsh-approval-gate.history', 'dsh-approval-gate.notice', 'dsh-approval-gate.settings'],
  )
})

await test('slots 缺失时安全退出（不抛错）', async () => {
  const ctx = { get: () => undefined, effect: (fn) => fn() }
  await mod.apply(ctx)
})

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exit(1)
