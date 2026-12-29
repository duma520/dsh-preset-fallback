/**
 * reconcile.js 的单元测试（不依赖 cordis，纯逻辑）。
 *
 * 跑法：node scaffold/test_reconcile.mjs
 */

import assert from 'node:assert/strict'

import {
  buildStandIn,
  chooseSource,
  errorText,
  reconcileAll,
  reconcileEntry,
  safeRelease,
} from '../lib/reconcile.js'

let passed = 0
const failures = []

function test(title, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok   ${title}`)
  } catch (error) {
    failures.push({ title, error })
    console.log(`FAIL ${title}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function asyncTest(title, fn) {
  return (async () => {
    try {
      await fn()
      passed += 1
      console.log(`ok   ${title}`)
    } catch (error) {
      failures.push({ title, error })
      console.log(`FAIL ${title}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })()
}

/** 造一个假名册：definitions 是 id → config 的 Map。 */
function fakeRoster(entries, options = {}) {
  const definitions = new Map(Object.entries(entries).map(([id, config]) => [id, { config, broken: undefined }]))
  const calls = { register: [], diagnostic: [] }
  const roster = {
    definitions,
    calls,
    has: id => definitions.has(id),
    config: id => definitions.get(id)?.config,
    record: id => definitions.get(id),
    async register(definition) {
      calls.register.push(definition.id)
      if (options.registerThrows !== undefined) throw new Error(options.registerThrows)
      if (definitions.has(definition.id)) throw new Error(`Duplicate agent preset: ${definition.id}`)
      const record = { config: definition, broken: options.standInBroken }
      definitions.set(definition.id, record)
      return async () => {
        definitions.delete(definition.id)
      }
    },
    async diagnostic(record) {
      calls.diagnostic.push(record.config?.id)
      return record?.broken
    },
  }
  return roster
}

const PTC = { id: 'ptc', name: 'PTC', plugins: [{ id: 'tool-fs' }, { id: 'tool-jobs' }] }
const STANDARD = { id: 'standard', name: 'Standard', plugins: [{ id: 'tool-fs' }] }

async function main() {
  test('errorText 对 Error 取 message，对其它取 String', () => {
    assert.equal(errorText(new Error('boom')), 'boom')
    assert.equal(errorText('plain'), 'plain')
    assert.equal(errorText(42), '42')
  })

  test('chooseSource 按优先级返回第一个在册来源', () => {
    const roster = fakeRoster({ standard: STANDARD, ptc: PTC })
    assert.deepEqual(chooseSource(roster, ['ptc', 'standard']), { id: 'ptc', config: PTC })
    assert.deepEqual(chooseSource(roster, ['nope', 'standard']), { id: 'standard', config: STANDARD })
    assert.equal(chooseSource(roster, ['nope', 'also-nope']), undefined)
    assert.equal(chooseSource(roster, undefined), undefined)
  })

  test('buildStandIn 换 id / 换名 / 克隆 plugins，不改来源 config', () => {
    const def = buildStandIn('ops-ptc', 'ptc', PTC)
    assert.equal(def.id, 'ops-ptc')
    assert.match(def.name, /降级占位/)
    assert.match(def.description, /ptc/)
    assert.deepEqual(def.plugins, PTC.plugins)
    assert.notEqual(def.plugins, PTC.plugins, 'plugins 必须是克隆，不能共享引用')
    assert.notEqual(def.plugins[0], PTC.plugins[0], 'plugins 元素也要深克隆')
    assert.equal(PTC.id, 'ptc', '来源定义不能被写坏')
  })

  test('buildStandIn 遇到空 plugins 要抛错', () => {
    assert.throws(() => buildStandIn('x', 'empty', { id: 'empty', plugins: [] }), /declares no plugins/)
    assert.throws(() => buildStandIn('x', 'none', { id: 'none' }), /declares no plugins/)
  })

  await asyncTest('真预设在册 → present，且不注册任何东西', async () => {
    const roster = fakeRoster({ 'ops-ptc': { id: 'ops-ptc', plugins: [{ id: 'a' }] }, ptc: PTC })
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, new Set())
    assert.equal(result.action, 'present')
    assert.equal(roster.calls.register.length, 0)
  })

  await asyncTest('缺席且来源可用 → 注册占位，action=stand-in 并记账', async () => {
    const roster = fakeRoster({ ptc: PTC, standard: STANDARD })
    const owned = new Set()
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    assert.equal(result.action, 'stand-in')
    assert.equal(result.source, 'ptc')
    assert.equal(typeof result.release, 'function')
    assert.deepEqual(roster.calls.register, ['ops-ptc'])
    assert.equal(roster.has('ops-ptc'), true)
    assert.equal(owned.has('ops-ptc'), true)
    assert.deepEqual(roster.config('ops-ptc').plugins, PTC.plugins)
  })

  await asyncTest('占位已在册且属于自己 → stand-in-kept，不重复注册', async () => {
    const roster = fakeRoster({ ptc: PTC })
    const owned = new Set()
    await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    roster.calls.register.length = 0
    const second = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    assert.equal(second.action, 'stand-in-kept')
    assert.equal(roster.calls.register.length, 0)
  })

  await asyncTest('在册但不是自己挂的（真预设回归）→ present', async () => {
    const roster = fakeRoster({ 'ops-ptc': { id: 'ops-ptc', plugins: [{ id: 'real' }] } })
    const owned = new Set() // 自己不持有 → 当作真预设
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    assert.equal(result.action, 'present')
    assert.equal(roster.calls.register.length, 0)
  })

  await asyncTest('来源全都不在册 → no-source，不注册', async () => {
    const roster = fakeRoster({})
    const owned = new Set()
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc', 'standard'] }, owned)
    assert.equal(result.action, 'no-source')
    assert.match(result.error, /一个都不在册/)
    assert.equal(roster.calls.register.length, 0)
    assert.equal(owned.size, 0)
  })

  await asyncTest('register 抛错 → register-failed，不记账', async () => {
    const roster = fakeRoster({ ptc: PTC }, { registerThrows: 'Duplicate agent preset: ops-ptc' })
    const owned = new Set()
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    assert.equal(result.action, 'register-failed')
    assert.match(result.error, /Duplicate/)
    assert.equal(owned.size, 0)
  })

  await asyncTest('占位挂载失败 → mount-broken，并撤销注册', async () => {
    const roster = fakeRoster({ ptc: PTC }, { standInBroken: 'audit failed: missing service' })
    const owned = new Set()
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    assert.equal(result.action, 'mount-broken')
    assert.match(result.error, /audit failed/)
    assert.equal(owned.size, 0, '挂不起来就不该占着 id')
    assert.equal(roster.has('ops-ptc'), false, '坏占位必须被撤掉，否则 resume 会从 not-found 变 invalid')
  })

  await asyncTest('target 非法 → invalid-rule', async () => {
    const roster = fakeRoster({ ptc: PTC })
    assert.equal((await reconcileEntry(roster, { target: '' }, new Set())).action, 'invalid-rule')
    assert.equal((await reconcileEntry(roster, {}, new Set())).action, 'invalid-rule')
    assert.equal((await reconcileEntry(roster, undefined, new Set())).action, 'invalid-rule')
  })

  await asyncTest('reconcileAll 串行处理多条规则，共用一份 owned', async () => {
    const roster = fakeRoster({ ptc: PTC, standard: STANDARD })
    const owned = new Set()
    const results = await reconcileAll(
      roster,
      [
        { target: 'ops-ptc', sources: ['ptc'] },
        { target: 'dsh-ops-ptc', sources: ['standard'] },
        { target: 'gone', sources: ['nope'] },
      ],
      owned,
    )
    assert.deepEqual(
      results.map(row => row.action),
      ['stand-in', 'stand-in', 'no-source'],
    )
    assert.deepEqual([...owned].sort(), ['dsh-ops-ptc', 'ops-ptc'])
    assert.deepEqual(roster.calls.register, ['ops-ptc', 'dsh-ops-ptc'])
  })

  await asyncTest('真预设回归时，调用方撤销占位后 id 立刻腾空', async () => {
    const roster = fakeRoster({ ptc: PTC })
    const owned = new Set()
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    assert.equal(result.action, 'stand-in')
    await result.release()
    owned.delete('ops-ptc')
    assert.equal(roster.has('ops-ptc'), false)
    // 换成真定义
    roster.definitions.set('ops-ptc', { config: { id: 'ops-ptc', plugins: [{ id: 'real' }] } })
    const again = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, owned)
    assert.equal(again.action, 'present')
  })

  await asyncTest('真预设在册但挂载失败 → present-broken，不误报 present', async () => {
    const roster = fakeRoster({ ptc: PTC })
    roster.definitions.set('ops-ptc', { config: { id: 'ops-ptc' }, broken: 'tool-executor-ptc 起不来' })
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, new Set())
    assert.equal(result.action, 'present-broken')
    assert.equal(result.error, 'tool-executor-ptc 起不来')
    assert.equal(roster.calls.register.length, 0, '不能去注册占位（同 id 已被占用）')
  })

  await asyncTest('真预设在册且可用 → present，且不去诊断之外的动作', async () => {
    const roster = fakeRoster({ ptc: PTC, 'ops-ptc': { id: 'ops-ptc', plugins: [{ id: 'x' }] } })
    const result = await reconcileEntry(roster, { target: 'ops-ptc', sources: ['ptc'] }, new Set())
    assert.equal(result.action, 'present')
    assert.equal(result.error, undefined)
    assert.deepEqual(roster.calls.diagnostic, ['ops-ptc'])
  })

  await asyncTest('safeRelease 吞掉释放异常、容忍非函数', async () => {
    await safeRelease(undefined)
    await safeRelease('not-a-function')
    await safeRelease(async () => {
      throw new Error('release blew up')
    })
  })

  console.log('')
  if (failures.length > 0) {
    console.error(`失败 ${failures.length} 项，通过 ${passed} 项`)
    for (const failure of failures) console.error(` - ${failure.title}: ${failure.error?.stack ?? failure.error}`)
    process.exitCode = 1
    return
  }
  console.log(`全部通过：${passed} 项`)
}

await main()
