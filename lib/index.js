/**
 * dsh-preset-fallback —— 给「预设消失导致会话无法恢复」加兜底。
 *
 * 症状：会话投影里记着 `ops-ptc`，但提供该预设的插件（dsh-ops）因版本门禁或 API
 * 变更没加载成功，于是 `agentPresets.resolve('ops-ptc')` 抛
 * `agent-preset/not-found: Unknown agent preset: ops-ptc`，整条 resume 直接失败。
 * DSH 自身在 resume 链路上**没有**回退到默认预设的逻辑。
 *
 * 做法：不动会话数据、不碰 app.asar。在「等一小会儿之后真预设仍然缺席」时，
 * 用 `agentPresets.register()` 注册一个**同 id 的占位预设**，plugins 列表借用
 * 另一个可用预设（默认 ptc）。因此：
 *   - 会话投影照旧写 ops-ptc → resolve 命中占位 → 会话能恢复、能继续干活；
 *   - 真插件修好并重启后，它在启动阶段就把真 ops-ptc 注册好，
 *     本插件等到宽限期结束看到「已在册且不是自己」→ 什么都不做 → 自动回到真 ops 工具面。
 *
 * 为什么必须等宽限期：占位一旦抢先注册，真插件再注册就会撞
 * `Duplicate agent preset`，反而永久挡住真预设。所以绝不能在自己的 apply 里立刻注册，
 * 而要等宿主把所有 bundle 插件都跑完（它们的预设注册都发生在启动阶段）。
 *
 * @module index.js
 */

import Schema from '@deepseek-ai/schemastery'
import { reconcileAll, safeRelease } from './reconcile.js'

/** 插件名（cordis 用）。 */
export const name = 'preset-fallback'

/**
 * 三个字段都是 volatile：
 *  - enabled / settleMs / rules 改动要立刻生效，不能重启插件（否则占位会被拆掉重装）；
 *  - volatile 字段在 apply 里读到的是「取值器」（有 .get()），非 volatile 读到的是裸值，
 *    统一 volatile 才能用同一种写法读。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile().description('总开关。'),
  settleMs: Schema.number()
    .default(4000)
    .volatile()
    .description('启动后等多久才动手（等真预设先注册，避免抢位导致 Duplicate）。'),
  rules: Schema.array(
    Schema.object({
      target: Schema.string().required().description('需要兜底的预设 id，例如 ops-ptc。'),
      sources: Schema.array(String)
        .default(['ptc', 'standard'])
        .description('借用的来源预设，按优先级排列。'),
    }),
  )
    .default([
      { target: 'ops-ptc', sources: ['ptc', 'standard'] },
      { target: 'dsh-ops-ptc', sources: ['ptc', 'standard'] },
    ])
    .volatile()
    .description('降级规则列表。'),
})

/**
 * 把 AgentPresetRegistry 包成 reconcile.js 需要的最小名册接口。
 * @param {any} registry agentPresets 服务实例
 */
function makeRoster(registry) {
  const definitions = registry.definitions
  return {
    has: id => definitions.has(id),
    config: id => definitions.get(id)?.config,
    record: id => definitions.get(id),
    register: definition => registry.register(definition),
    diagnostic: record => registry.diagnostic(record),
  }
}

/**
 * 读一个配置字段的当前值。
 *
 * volatile 字段在运行时是 `Volatile<T>`（有 `.get()`），但在某些装配路径下
 * （例如测试或非 volatile 的等价配置）拿到的可能就是裸值。两种都接受，
 * 免得因为读配置这一个动作让整个插件静默失效。
 *
 * @param {any} field 字段值或 Volatile 引用
 * @param {any} fallback 读不到时用的默认值
 */
function snapshot(field, fallback) {
  if (field === undefined || field === null) return fallback
  if (typeof field.get === 'function') {
    try {
      const value = field.get()
      return value === undefined ? fallback : value
    } catch {
      return fallback
    }
  }
  return field
}

/**
 * 给 registry.register 装一层「让位钩子」。
 *
 * 为什么必须有它：占位是用**同 id**注册进去的，一旦占了 id，真插件之后再调
 * `registry.register()` 就会撞 `Duplicate agent preset: <id>` 而注册失败——而
 * `AgentPresetRegistry.register` 只校验 id 非空与重名，真插件那边（dsh-ops）
 * 又是 catch 住只 warn，于是「真预设回来了却永远上不了位」，工具面永远停在占位。
 *
 * 所以这里把 `register` 包一层：只要有人要注册的 id 正被我们的占位占着，就先把占位
 * 撤掉再放行。撤占位是 await 的，真插件的注册紧跟着执行，不会出现空窗。
 *
 * 只做加法：所有参数原样转发，`this` 保持调用者语义，卸载时原样还原。
 *
 * @param {any} registry agentPresets 服务实例
 * @param {(id: string) => Promise<void>} yieldId 让出某个 id 的回调
 * @returns {() => void} 还原函数
 */
function guardRegister(registry, yieldId) {
  const original = registry.register
  if (typeof original !== 'function') return () => {}

  const wrapped = async function register(definition) {
    const id = definition && definition.id
    if (typeof id === 'string') await yieldId(id)
    return await original.call(this, definition)
  }

  try {
    registry.register = wrapped
  } catch {
    // 服务被冻结或无写权限，退化成「不拦」——占位仍能用，只是让位要等重启
    return () => {}
  }

  return () => {
    // 只有当它还是我们这一层时才还原，避免把别人后装的包装也一起拆了
    try {
      if (registry.register === wrapped) registry.register = original
    } catch {
      // ignore
    }
  }
}

/**
 * 取一个可用的日志器。
 *
 * `logger` 不是通过 reflect 注入的服务，而是 Context 构造时直接挂在实例上的
 * （cordis 源码：`this.logger = new LoggerService(self)`），所以 `ctx.logger` 能读到；
 * 但它不是特殊属性名，一旦这条路径变了就会抛 `cannot get property "logger" without inject`，
 * 因此包一层 try/catch，失败就退化成空日志器 —— 日志丢了可以接受，插件崩了不行。
 *
 * @param {any} ctx cordis context
 */
function loggerFor(ctx) {
  try {
    const logger = ctx.logger
    if (typeof logger === 'function') return logger('preset-fallback')
    if (logger !== undefined && logger !== null) return logger
  } catch {
    // 落到下面的空日志器
  }
  return {
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  }
}

export function apply(ctx, config) {
  const logger = loggerFor(ctx)
  /** 本插件当前持有占位的预设 id。 */
  const owned = new Set()
  /** target → release 函数。 */
  const releases = new Map()
  /** 已装上的让位钩子还原函数。 */
  const guards = []
  /** 已经装过钩子的 registry（同一个实例只装一次）。 */
  const guarded = new WeakSet()
  /** 串行化，避免两次对账并发注册。 */
  let chain = Promise.resolve()
  /** 定时器句柄，卸载时清掉。 */
  let timer = undefined
  let disposed = false

  const enabled = () => snapshot(config.enabled, true) !== false

  /** 一个预设是不是「别人注册的真预设」。 */
  const rules = () => {
    const value = snapshot(config.rules, [])
    return Array.isArray(value) ? value : []
  }

  /**
   * 当前拿到 agentPresets 的那个 context。
   *
   * 必须用 inject 回调给的 child，不能直接用外层 ctx：cordis 的 ReflectService
   * store 是「每个 context 一份」，服务注册在谁的 store 里只有谁的 reflect 读得到。
   * 外层 ctx 没注入 agentPresets，`ctx.get` 大概率返回 undefined，那样本插件会静默永不动作。
   */
  let injected

  function resolveRegistry() {
    for (const ctxLike of [injected, ctx]) {
      if (ctxLike === undefined) continue
      try {
        const registry = ctxLike.get('agentPresets')
        if (registry !== undefined && registry !== null) return registry
      } catch {
        // context 已失效（插件卸载中）或服务被撤销，换下一个
      }
    }
    return undefined
  }

  /**
   * 确保当前 registry 上装了让位钩子。
   *
   * 一旦真插件要注册我们占着的 id，钩子会先把占位撤掉，让真预设顺利上位——
   * 这就是「等 ops 能用了再继续用 ops」，不用等重启。
   */
  function ensureGuard(registry) {
    if (guarded.has(registry)) return
    guarded.add(registry)
    guards.push(
      guardRegister(registry, async id => {
        if (!owned.has(id)) return
        const release = releases.get(id)
        releases.delete(id)
        owned.delete(id)
        if (release !== undefined) await safeRelease(release)
        logger.info('预设 %s 的真身开始注册，已撤掉占位让位。', id)
      }),
    )
  }

  async function reconcileOnce(reason) {
    if (disposed || !enabled()) return
    const registry = resolveRegistry()
    if (registry === undefined) {
      logger.debug('agentPresets 服务还没出现（%s），跳过本轮', reason)
      return
    }

    ensureGuard(registry)
    const roster = makeRoster(registry)
    let results
    try {
      results = await reconcileAll(roster, rules(), owned)
    } catch (error) {
      logger.warn('对账失败（%s）：%s', reason, error instanceof Error ? error.message : String(error))
      return
    }

    for (const result of results) {
      switch (result.action) {
        case 'stand-in': {
          const previous = releases.get(result.target)
          if (previous !== undefined) await safeRelease(previous)
          releases.set(result.target, result.release)
          owned.add(result.target)
          logger.warn(
            '预设 %s 缺席，已用 %s 的工具面顶上（占位名会标明「降级占位」）；真预设回来并重启后会自动让位。',
            result.target,
            result.source,
          )
          break
        }
        case 'present': {
          // 真预设在册：如果我们还留着占位，撤掉让位。
          const previous = releases.get(result.target)
          if (previous !== undefined) {
            await safeRelease(previous)
            releases.delete(result.target)
            owned.delete(result.target)
            logger.info('预设 %s 已由真正的提供者注册，撤销占位。', result.target)
          }
          break
        }
        case 'present-broken':
          // 真预设在册但挂不起来。同 id 已经被它占住，我们注册会撞 Duplicate，
          // 只能如实告警 —— 比起静默失败，用户至少知道该去修那个插件。
          logger.warn(
            '预设 %s 在册但挂载失败，无法顶替（同 id 已被占用）：%s',
            result.target,
            result.error ?? '(无诊断信息)',
          )
          break
        case 'stand-in-kept':
          break
        case 'no-source':
        case 'mount-broken':
        case 'build-failed':
        case 'register-failed':
          logger.warn('%s：%s', result.target, result.error ?? result.action)
          break
        case 'invalid-rule':
          logger.warn('规则无效：%s', result.error)
          break
        default:
          logger.debug('%s → %s', result.target, result.action)
          break
      }
    }
  }

  /** 排队执行一次对账（串行、去抖）。 */
  function schedule(reason) {
    if (disposed) return
    chain = chain.then(() => reconcileOnce(reason)).catch(error => {
      logger.warn('对账任务异常：%s', error instanceof Error ? error.message : String(error))
    })
  }

  /** 延迟触发（重启定时器）。 */
  function scheduleLater(reason, delayMs) {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      schedule(reason)
    }, Math.max(0, delayMs))
    // 不阻塞进程退出
    if (typeof timer?.unref === 'function') timer.unref()
  }

  ctx.inject(['agentPresets'], child => {
    injected = child

    // 启动阶段：等所有 bundle 插件都注册完预设再动手。
    // 注意不能写 `Number(x) || 4000`：settleMs=0 是合法的（测试与「立刻对账」都用它），
    // 而 0 是 falsy，会被 || 悄悄改成 4000，测试就会以为插件没动作。
    const settle = Number(snapshot(config.settleMs, 4000))
    scheduleLater('startup', Number.isFinite(settle) && settle >= 0 ? settle : 4000)

    // 有插件激活/卸载时重新看一眼（去抖，避免连续事件把占位拆了又装）。
    child.on('internal/plugin', () => scheduleLater('plugin-change', 1500))
  })

  // 规则热更新：volatile 字段没有 subscribe，靠 loader 的 volatile-update 事件。
  // 注意：effect 只追踪「服务」，追踪不到 volatile 的 .get()，所以不能用 effect 当监听器。
  ctx.on('loader/volatile-update', paths => {
    // path 是字段路径数组，具体层数取决于 loader 怎么派发（可能带行 id 前缀），
    // 因此只比对最后一段，避免因为多一层前缀就永远匹配不上。
    const watched = new Set(['rules', 'enabled', 'settleMs'])
    const touched = paths.some(path => path.length > 0 && watched.has(path[path.length - 1]))
    if (!touched) return
    if (!enabled()) {
      // 关掉开关时把占位还回去，别留着一个没人管的 id。
      const pending = [...releases.entries()]
      releases.clear()
      owned.clear()
      void Promise.all(pending.map(([, release]) => safeRelease(release)))
      return
    }
    schedule('config-changed')
  })

  // 卸载：撤掉全部占位，把 id 还给真正的提供者。
  ctx.effect(
    () => () => {
      disposed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      const pending = [...releases.values()]
      releases.clear()
      owned.clear()
      for (const restore of guards.splice(0)) {
        try {
          restore()
        } catch {
          // 还原失败不影响卸载
        }
      }
      void Promise.all(pending.map(release => safeRelease(release)))
    },
    'preset-fallback: placeholder cleanup',
  )
}
