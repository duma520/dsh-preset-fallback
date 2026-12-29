/**
 * 预设降级对账的纯逻辑（不依赖 cordis，可单独测试）。
 *
 * 背景：DSH 恢复会话时读的是 Session 投影里的 `agentPreset` 字符串，
 * 然后 `agentPresets.resolve(id)`，找不到就抛 `agent-preset/not-found`，
 * 整条 resume 直接失败，**没有兜底**。
 *
 * 本模块的解法：不动任何会话数据，而是在「真预设缺席」时注册一个**同 id 的占位预设**，
 * 工具面借用另一个可用预设（默认 ptc）的 plugins 列表。于是：
 *   - 会话投影仍写 `ops-ptc` → resolve 成功 → 会话能恢复；
 *   - 将来真插件修好、真 ops-ptc 注册成功 → 同 id 解析到真定义 → 自动回到 ops 工具面。
 *
 * 「真预设回来后自动让位」的实现要点：
 *   占位一旦注册就占住了同一个 id，真插件再调 register() 会撞
 *   `Duplicate agent preset`。所以调用方必须（a）把本插件自己的占位 id 记在 `owned` 集合里，
 *   （b）真预设出现时先撤销占位。第（c）步「真插件已经错过了注册时机」由调用方的
 *   重启提示兜住 —— 因为 plugin 顺序把本插件排在提供者之后，重启后真预设先注册，本插件看到
 *   present 直接退出，自然不会抢位。
 *
 * @module reconcile.js
 */

/** 把任意异常压成一行可读文本。 */
export function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 从候选来源里挑第一个「当前真的在册」的预设。
 * @param {{ config: (id: string) => any }} roster 名册访问器
 * @param {string[]} sources 候选来源 id，按优先级排列
 * @returns {{ id: string, config: any } | undefined}
 */
export function chooseSource(roster, sources) {
  for (const id of sources ?? []) {
    const config = roster.config(id)
    if (config !== undefined && config !== null) return { id, config }
  }
  return undefined
}

/**
 * 按来源预设的定义造一个同 id 占位定义。
 * 只改 id / 名称 / 描述，plugins 列表原样克隆 —— 所以工具面与来源预设完全一致。
 * @param {string} target 缺席的预设 id（如 ops-ptc）
 * @param {string} sourceId 借用的来源预设 id（如 ptc）
 * @param {any} sourceConfig 来源预设的 config
 * @returns {any} 可直接交给 registry.register() 的定义
 */
export function buildStandIn(target, sourceId, sourceConfig) {
  const plugins = sourceConfig?.plugins
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new Error(`source preset "${sourceId}" declares no plugins`)
  }
  return {
    ...sourceConfig,
    id: target,
    name: `${target} · 降级占位（工具面同 ${sourceId}）`,
    description: `真 ${target} 预设缺席时由 dsh-preset-fallback 顶替，工具面借用 ${sourceId}。真预设回来后自动让位。`,
    plugins: structuredClone(plugins),
  }
}

/**
 * 对一条降级规则做一次对账。
 *
 * @param {any} roster 名册访问器（见 index.js 的 makeRoster）
 * @param {{ target: string, sources: string[], providers?: string[] }} entry 规则
 * @param {Set<string>} owned 本插件当前持有占位的 target 集合（**必须传**，否则会把自己的占位
 *        误判成「真预设已回归」而反复撤销重装）
 * @returns {Promise<{ target: string, action: string, source?: string, error?: string, release?: any }>}
 *   action 取值：
 *     present        —— 真预设在册且可用，什么都不做（若 owned 里有，先撤占位让位）
 *     present-broken —— 真预设在册但挂载失败（diagnostic 有值），只能告警，不能顶替
 *     stand-in-kept  —— 占位已在册，本轮无需动作
 *     stand-in       —— 本轮新注册了占位
 *     no-source      —— 连来源预设都不在，放弃
 *     invalid-rule / build-failed / register-failed / mount-broken —— 失败分类
 */
export async function reconcileEntry(roster, entry, owned) {
  const held = owned instanceof Set ? owned : new Set()
  const target = entry?.target
  if (typeof target !== 'string' || target.trim() === '') {
    return { target: String(target), action: 'invalid-rule', error: 'target must be a non-empty string' }
  }

  if (roster.has(target)) {
    // 在册 —— 但可能是我们自己挂的占位。
    if (held.has(target)) return { target, action: 'stand-in-kept' }
    // 是别人注册的真预设。它「在册」不等于「能用」：register() 只把挂载失败写进
    // record.broken，不抛错。真预设挂不起来时 resume 会抛 agent-preset/invalid，
    // 症状从 not-found 变成 invalid，一样进不去会话。这里如实报告，交给调用方告警；
    // 不去删别人的注册 —— 对方手里握着 release 闭包，删了会互相踩。
    let broken
    try {
      const record = roster.record(target)
      broken = record === undefined ? 'register 之后记录消失' : await roster.diagnostic(record)
    } catch (error) {
      broken = errorText(error)
    }
    if (broken !== undefined && broken !== null) {
      return { target, action: 'present-broken', error: String(broken) }
    }
    return { target, action: 'present' }
  }

  // 真预设不在册。若我们之前挂过占位而它现在消失了（比如配置热更新撤销），清掉记账。
  held.delete(target)

  const source = chooseSource(roster, entry.sources ?? [])
  if (source === undefined) {
    return {
      target,
      action: 'no-source',
      error: `候选来源 [${(entry.sources ?? []).join(', ')}] 一个都不在册`,
    }
  }

  let definition
  try {
    definition = buildStandIn(target, source.id, source.config)
  } catch (error) {
    return { target, action: 'build-failed', source: source.id, error: errorText(error) }
  }

  let release
  try {
    release = await roster.register(definition)
  } catch (error) {
    // 典型情况：真插件刚好在这一刻抢先注册了同名预设，或它自己也报了 Duplicate。
    return { target, action: 'register-failed', source: source.id, error: errorText(error) }
  }

  // register() 内部已 await activate()，挂载失败只写 record.broken 而不抛。
  // 必须复核：占位挂不起来就不能留着，否则 resume 会从 not-found 变成 invalid，更难排查。
  const record = roster.record(target)
  const broken = record === undefined ? 'register 之后记录消失' : await roster.diagnostic(record)
  if (broken !== undefined && broken !== null) {
    await safeRelease(release)
    return { target, action: 'mount-broken', source: source.id, error: String(broken) }
  }

  held.add(target)
  return { target, action: 'stand-in', source: source.id, release }
}

/** 对全部规则依次对账（串行，避免同时注册多个 id 时的次序问题）。 */
export async function reconcileAll(roster, entries, owned) {
  const held = owned instanceof Set ? owned : new Set()
  const results = []
  for (const entry of entries ?? []) {
    results.push(await reconcileEntry(roster, entry, held))
  }
  return results
}

/** 释放注册时不抛错，避免清理阶段掩盖真正的失败原因。 */
export async function safeRelease(release) {
  if (typeof release !== 'function') return
  try {
    await release()
  } catch {
    // 释放失败无需上抛：进程退出时 cordis 自己会收尾。
  }
}
