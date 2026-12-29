/**
 * apply() 的冒烟测试：用一个假 cordis context 跑一遍装配，确认
 *  - 插件能正常 import（@deepseek-ai/schemastery 解析得开）；
 *  - Config 默认值能解析成 volatile 引用；
 *  - 真预设在册时不动手；
 *  - 真预设缺席时按规则注册占位；
 *  - enabled=false 时不注册。
 *
 * 跑法：node scaffold/test_apply.mjs
 * 说明：@deepseek-ai/schemastery 从 profile 的 node_modules 解析，所以脚本自己先建
 * 一个临时 node_modules 软链（只在临时目录里，不污染插件目录）。
 */

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PROFILE_ROOT = join(homedir(), '.dsh', 'profiles', 'desktop')

const work = mkdtempSync(join(tmpdir(), 'preset-fallback-'))
let passed = 0
let failed = 0

function ok(title) {
  passed += 1
  console.log(`ok   ${title}`)
}

function bad(title, error) {
  failed += 1
  console.log(`FAIL ${title}: ${error instanceof Error ? error.message : String(error)}`)
}

async function check(title, fn) {
  try {
    await fn()
    ok(title)
  } catch (error) {
    bad(title, error)
  }
}

/** 造一个假 context。 */
function fakeContext({ definitions = new Map(), settleMs } = {}) {
  const listeners = new Map()
  const injected = []
  const effects = []
  const logs = []
  const registry = {
    definitions,
    async register(definition) {
      if (definitions.has(definition.id)) throw new Error(`Duplicate agent preset: ${definition.id}`)
      const record = { config: definition }
      definitions.set(definition.id, record)
      return async () => definitions.delete(definition.id)
    },
    async diagnostic() {
      return undefined
    },
  }
  const ctx = {
    get(name) {
      return name === 'agentPresets' ? registry : undefined
    },
    logger() {
      return {
        info: (...args) => logs.push(['info', ...args]),
        warn: (...args) => logs.push(['warn', ...args]),
        debug: () => {},
        error: (...args) => logs.push(['error', ...args]),
      }
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    inject(deps, callback) {
      injected.push([deps, callback])
    },
    effect(callback, label) {
      effects.push({ callback, label })
      return () => {}
    },
  }
  return { ctx, registry, listeners, injected, effects, logs, definitions }
}

/** 等一个 tick，让 setTimeout(0) 跑完。 */
function tick(ms = 0) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function main() {
  // 1. 在临时目录里放一份插件副本 + schemastery 软链
  const stage = join(work, 'pkg')
  mkdirSync(stage, { recursive: true })
  cpSync(join(PLUGIN_ROOT, 'lib'), join(stage, 'lib'), { recursive: true })
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: 'probe', type: 'module' }))
  const scopeDir = join(stage, 'node_modules', '@deepseek-ai')
  mkdirSync(scopeDir, { recursive: true })
  try {
    symlinkSync(join(PROFILE_ROOT, 'node_modules', '@deepseek-ai', 'schemastery'), join(scopeDir, 'schemastery'), 'junction')
  } catch (error) {
    console.log(`WARN 无法建立 schemastery 软链：${error.message}`)
  }

  const mod = await import(pathToFileURL(join(stage, 'lib', 'index.js')).href)

  await check('导出 name / Config / apply', async () => {
    assert.equal(mod.name, 'preset-fallback')
    assert.equal(typeof mod.apply, 'function')
    assert.equal(typeof mod.Config, 'function')
  })

  await check('Config 默认值可解析，且三个字段都是 volatile（有 .get）', async () => {
    const parsed = mod.Config({})
    assert.equal(typeof parsed.enabled.get, 'function')
    assert.equal(parsed.enabled.get(), true)
    assert.equal(typeof parsed.settleMs.get, 'function')
    assert.equal(parsed.settleMs.get(), 4000)
    assert.equal(typeof parsed.rules.get, 'function')
    const rules = parsed.rules.get()
    assert.equal(rules.length, 2)
    assert.equal(rules[0].target, 'ops-ptc')
    assert.deepEqual(rules[0].sources, ['ptc', 'standard'])
    assert.equal(rules[1].target, 'dsh-ops-ptc')
  })

  await check('apply 装配不抛错：注册了 inject、on、effect', async () => {
    const env = fakeContext()
    const config = mod.Config({ settleMs: 0 })
    mod.apply(env.ctx, config)
    assert.equal(env.injected.length, 1, '应该注册一个 ctx.inject')
    assert.deepEqual(env.injected[0][0], ['agentPresets'])
    assert.equal(env.listeners.has('loader/volatile-update'), true, '应该监听 loader/volatile-update')
    assert.ok(env.effects.length >= 1, '应该留一个卸载清理 effect')
  })

  await check('真预设在册 → 不注册该 id 的占位（别的规则照旧）', async () => {
    const definitions = new Map([['ops-ptc', { config: { id: 'ops-ptc', plugins: [{ id: 'real' }] } }], ['ptc', { config: { id: 'ptc', plugins: [{ id: 'tool-fs' }] } }]])
    const env = fakeContext({ definitions })
    // 只留一条规则，避免第二条默认规则（dsh-ops-ptc）干扰断言
    mod.apply(env.ctx, mod.Config({ settleMs: 0, rules: [{ target: 'ops-ptc', sources: ['ptc'] }] }))
    env.injected[0][1](env.ctx) // 触发 inject 回调
    await tick(20)
    assert.equal(definitions.get('ops-ptc').config.plugins[0].id, 'real', '真预设不能被改写')
    assert.equal(definitions.size, 2, '不应该多出记录')
  })

  await check('真预设缺席 → 注册同 id 占位，plugins 借用 ptc', async () => {
    const ptcPlugins = [{ id: 'tool-fs' }, { id: 'tool-jobs' }]
    const definitions = new Map([['ptc', { config: { id: 'ptc', plugins: ptcPlugins } }]])
    const env = fakeContext({ definitions })
    mod.apply(env.ctx, mod.Config({ settleMs: 0 }))
    env.injected[0][1](env.ctx)
    await tick(20)
    const record = definitions.get('ops-ptc')
    assert.ok(record !== undefined, 'ops-ptc 占位应该已被注册')
    assert.match(record.config.name, /降级占位/)
    assert.deepEqual(record.config.plugins, ptcPlugins)
    assert.notEqual(record.config.plugins, ptcPlugins, 'plugins 必须是克隆')
    // dsh-ops-ptc 也应被顶上（默认规则两条）
    assert.ok(definitions.has('dsh-ops-ptc'), '第二条规则也要生效')
  })

  await check('enabled=false → 什么都不注册', async () => {
    const definitions = new Map([['ptc', { config: { id: 'ptc', plugins: [{ id: 'tool-fs' }] } }]])
    const env = fakeContext({ definitions })
    mod.apply(env.ctx, mod.Config({ settleMs: 0, enabled: false }))
    env.injected[0][1](env.ctx)
    await tick(20)
    assert.equal(definitions.has('ops-ptc'), false)
  })

  await check('来源全缺 → 不注册，只记 warn', async () => {
    const definitions = new Map()
    const env = fakeContext({ definitions })
    mod.apply(env.ctx, mod.Config({ settleMs: 0, rules: [{ target: 'ops-ptc', sources: ['nope'] }] }))
    env.injected[0][1](env.ctx)
    await tick(20)
    assert.equal(definitions.size, 0)
    assert.ok(env.logs.some(row => row[0] === 'warn'), '应该留下 warn 日志')
  })

  await check('让位钩子：真插件后来注册同 id 时，占位先撤掉让它上位', async () => {
    const definitions = new Map([['ptc', { config: { id: 'ptc', plugins: [{ id: 'tool-fs' }] } }]])
    const env = fakeContext({ definitions })
    mod.apply(env.ctx, mod.Config({ settleMs: 0, rules: [{ target: 'ops-ptc', sources: ['ptc'] }] }))
    env.injected[0][1](env.ctx)
    await tick(20)
    assert.ok(definitions.has('ops-ptc'), '占位应先在册')
    assert.match(definitions.get('ops-ptc').config.name, /降级占位/)
    // 真插件此刻来注册同 id —— 钩子必须先把占位撤掉，否则会撞 Duplicate
    const realPlugins = [{ id: 'ops_bash' }]
    const release = await env.registry.register({ id: 'ops-ptc', name: 'OPS (PTC)', plugins: realPlugins })
    assert.equal(typeof release, 'function', '真身应注册成功')
    assert.equal(definitions.get('ops-ptc').config.name, 'OPS (PTC)', '在册的必须是真身，不是占位')
    assert.deepEqual(definitions.get('ops-ptc').config.plugins, realPlugins)
    assert.ok(env.logs.some(row => String(row[1]).includes('让位')), '应留下让位日志')
  })

  await check('让位钩子：只对占着的 id 生效，别的 id 原样放行', async () => {
    const definitions = new Map([['ptc', { config: { id: 'ptc', plugins: [{ id: 'tool-fs' }] } }]])
    const env = fakeContext({ definitions })
    mod.apply(env.ctx, mod.Config({ settleMs: 0, rules: [{ target: 'ops-ptc', sources: ['ptc'] }] }))
    env.injected[0][1](env.ctx)
    await tick(20)
    const before = definitions.get('ops-ptc').config.name
    // 注册一个跟我们无关的 id，占位不能被牵连
    await env.registry.register({ id: 'unrelated', plugins: [{ id: 'x' }] })
    assert.equal(definitions.get('ops-ptc').config.name, before, '无关 id 注册不应动占位')
    assert.ok(definitions.has('unrelated'))
  })

  await check('卸载后 register 被还原（不再是我们那层包装）', async () => {
    const definitions = new Map([['ptc', { config: { id: 'ptc', plugins: [{ id: 'tool-fs' }] } }]])
    const env = fakeContext({ definitions })
    const originalRegister = env.registry.register
    mod.apply(env.ctx, mod.Config({ settleMs: 0, rules: [{ target: 'ops-ptc', sources: ['ptc'] }] }))
    env.injected[0][1](env.ctx)
    await tick(20)
    assert.notEqual(env.registry.register, originalRegister, '在装期间 register 应被包装')
    for (const { callback } of env.effects) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanup()
    }
    await tick(20)
    assert.equal(env.registry.register, originalRegister, '卸载后必须还原成原函数')
  })

  await check('卸载清理会撤销占位', async () => {
    const definitions = new Map([['ptc', { config: { id: 'ptc', plugins: [{ id: 'tool-fs' }] } }]])
    const env = fakeContext({ definitions })
    mod.apply(env.ctx, mod.Config({ settleMs: 0 }))
    env.injected[0][1](env.ctx)
    await tick(20)
    assert.ok(definitions.has('ops-ptc'), '占位应先存在')
    // 找到卸载 effect（callback 返回函数的那个）并执行它的清理函数
    for (const { callback } of env.effects) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanup()
    }
    await tick(20)
    assert.equal(definitions.has('ops-ptc'), false, '卸载后占位必须撤销')
  })

  rmSync(work, { recursive: true, force: true })

  console.log('')
  if (failed > 0) {
    console.error(`失败 ${failed} 项，通过 ${passed} 项`)
    process.exitCode = 1
    return
  }
  console.log(`全部通过：${passed} 项`)
}

await main()
