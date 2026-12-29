# dsh-preset-fallback —— 预设缺席时的降级兜底

一句话：**当某个 agent preset（比如 `ops-ptc`）因为插件没加载而消失时，让记着它的老会话照样能打开。**

- 适合谁：装了一堆第三方 DSH 插件、经常遇到「会话打不开 / resume failed」的人。
- 解决什么问题：DSH 恢复会话时无条件 `agentPresets.resolve(记录的 preset id)`，找不到就抛 `agent-preset/not-found`，整条 resume 直接失败，**官方没有任何回退到默认预设的逻辑**。
- 分发形态：GitHub 仓库 <https://github.com/duma520/dsh-preset-fallback>，MIT 许可；`package.json` 标了 `private: true`，不发布到 npm，以 GitHub Release zip 或源码 clone 分发。

---

## 目录

- [1. 症状长什么样](#1-症状长什么样)
- [2. 为什么会这样（根因）](#2-为什么会这样根因)
- [3. 本插件怎么解决](#3-本插件怎么解决)
- [4. 安装](#4-安装)
- [5. 配置项](#5-配置项)
- [6. 日志怎么看](#6-日志怎么看)
- [7. 它不做什么（边界）](#7-它不做什么边界)
- [8. 排错手册](#8-排错手册)
- [9. 实现原理（技术参考）](#9-实现原理技术参考)
- [10. 目录结构与开发](#10-目录结构与开发)
- [11. 版本更新简介](#11-版本更新简介)
- [12. 已知限制与安全说明](#12-已知限制与安全说明)
- [13. FAQ](#13-faq)
- [14. 贡献与许可](#14-贡献与许可)

---

## 1. 症状长什么样

打开一个老会话，界面顶部弹红条：

```
resume failed for session "session-2b93208a-…": RemoteError:
Unknown agent preset: ops-ptc (gateway/internal)
```

会话内容还在磁盘上，但就是进不去。换一个会话能开——只有那些曾经切到过 `ops-ptc` 的会话打不开。

## 2. 为什么会这样（根因）

三件事叠在一起：

1. **`ops-ptc` 不是宿主内置预设**，它是 `dsh-ops` 插件在运行时调 `agentPresets.register()` 注册进来的。宿主自身只内置 `standard` / `ptc` / `minimal` / `cordis` / `netdisk`。
2. **插件一旦被 startup 拒绝，预设就不存在。** 常见拒绝原因：
   - 版本门禁：`dsh-ops@0.5.5` 声明 `engines.dsh: ">=0.2.2-rc.1 <0.2.3-0"`，桌面端升到 `0.2.3-alpha.2` 后不满足 → `dsh: skipping profile bundle "dsh-ops"`。
   - API 变更：`cordis` 4.2 把 `ctx.root` 从字符串属性改成了 `Symbol.for("cordis.root")`，老插件读 `ctx.root` 会抛 `cannot get property "root" without inject`。
3. **resume 链路上没有兜底。** `composeAgent()` 里是 `const resolvedId = (await presets.resolve(presetId)).id;`，没有 try/catch，也没有「回退到 defaultId」的分支。`resolve()` 内部只有 `id ?? this.defaultId` —— 而会话里记的是字符串 `"ops-ptc"`，不是 `undefined`，`??` 根本不生效。

> 唯一有真回退的是前端的 `restoreBlank()`，但它只处理**空白草稿会话**；已经聊过的会话不走那里。

## 3. 本插件怎么解决

**不删数据、不改 app.asar。**

启动后等一小会儿（默认 4 秒，让所有 bundle 插件把自己的预设注册完），然后逐条检查规则里点名要兜底的 id：

| 情况 | 动作 |
| --- | --- |
| 真预设在册且可用 | 什么都不做 |
| 真预设在册但挂载失败（`diagnostic` 有值）| 只告警，不去抢 id（抢了会 `Duplicate`） |
| 真预设**不在册**，但来源预设（`ptc`）在 | 注册一个**同 id 的占位预设**，工具面借用来源预设的 plugins |
| 连来源预设都不在 | 放弃，只记 warn |

占位预设的名字会带明显的后缀：`ops-ptc · 降级占位（工具面同 ptc）`，在预设选择器里一眼可辨。

于是：

- 会话投影里仍是 `ops-ptc` → `resolve()` 命中占位 → **会话能恢复、能继续干活**；
- 将来你把 `dsh-ops` 修好（或作者发了新版）、重启 DSH：真 `ops-ptc` 在启动阶段先注册好 → 本插件看到「在册且不是我挂的」→ 不动作 → **自动回到真 ops 工具面**，无需手工清理。

## 4. 安装

### 4.1 目录

插件本体放在一个固定目录 `<插件目录>`（本说明以 `%USERPROFILE%\dsh-plugins\dsh-preset-fallback` 为例，可放任意位置，只要后面三处引用保持一致）。

**从 GitHub Release 安装**：下载 Release 资产 `dsh-preset-fallback-v1.1.0.zip`，解压得到 `dsh-preset-fallback-v1.1.0/`，把该目录作为 `<插件目录>`。zip 内含 `package.json`、`cordis.patch.yml`、`lib/`、`README.md`、`INSTALL.txt`、`LICENSE`、`软件升级迭代记录.md`、`避坑指南.md`；**不含** `scaffold/`（测试需 clone 仓库后跑）和 `version/`（历史归档）。

### 4.2 接进 desktop profile（两步）

**第一步**，编辑 `%USERPROFILE%\.dsh\profiles\desktop\package.json`：

```jsonc
{
  "dependencies": {
    "@duma520/dsh-preset-fallback": "link:<插件目录>"
  },
  "dsh": {
    "profile": {
      "bundles": [
        // … 前面若干项 …
        "dsh-ops",
        "@duma520/dsh-preset-fallback",   // ← 必须排在提供者之后
        // … 后面若干项 …
      ]
    }
  }
}
```

**顺序很重要**：本插件要排在**所有可能注册你要兜底的预设的插件之后**。原因见 [9.3](#93-为什么必须等宽限期)。

**第二步**，建 junction（Windows 用 `mklink /J` 在某些 shell 里会静默失败，建议用 PowerShell）：

```powershell
New-Item -ItemType Junction `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@duma520\dsh-preset-fallback" `
  -Target "<插件目录>"
```

### 4.3 重启 DSH

预设注册发生在启动阶段，改完必须重启桌面端。

## 5. 配置项

配置写在 `cordis.patch.yml` 里，也可以在宿主的插件配置界面改（三个字段都是 `volatile`，改完立刻生效、不重启插件）。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 总开关。关掉时会把已挂的占位全部撤销 |
| `settleMs` | number | `4000` | 启动后等多久才动手。**别调到 0**，见 [9.3](#93-为什么必须等宽限期) |
| `rules` | array | 见下 | 降级规则列表 |

`rules` 默认值：

```yaml
rules:
  - target: ops-ptc
    sources: [ptc, standard]
  - target: dsh-ops-ptc
    sources: [ptc, standard]
```

- `target`：需要兜底的预设 id（缺席时会被顶替的那个）。
- `sources`：借用谁的 plugins 列表，按优先级排列，取第一个在册的。

**加自己的规则**：比如你还有个 `my-team-preset` 来自某个容易挂的插件：

```yaml
rules:
  - target: ops-ptc
    sources: [ptc, standard]
  - target: my-team-preset
    sources: [standard]
```

### 5.1 完整配置示例（`cordis.patch.yml`）

下面就是本插件默认的 `cordis.patch.yml`，可直接对照修改（`enabled` 总开关、`settleMs` 宽限期毫秒数、`rules` 规则列表）：

```yaml
- insert:
    - id: preset-fallback
      name: '@duma520/dsh-preset-fallback'
      config:
        enabled: true
        settleMs: 4000
        rules:
          - target: ops-ptc
            sources:
              - ptc
              - standard
          - target: dsh-ops-ptc
            sources:
              - ptc
              - standard
```

改配置后由宿主的 `loader/volatile-update` 事件重新对账，无需重启插件；若宿主没有派发该事件，重启桌面端即可。

## 6. 日志怎么看

日志器名是 `preset-fallback`。三条关键行：

**顶上了**（warn 级）：

```
预设 ops-ptc 缺席，已用 ptc 的工具面顶上（占位名会标明「降级占位」）；真预设回来并重启后会自动让位。
```

**让位了**（info 级）——说明真插件修好了：

```
预设 ops-ptc 已由真正的提供者注册，撤销占位。
```

**真预设在册但坏着**（warn 级）——这种本插件救不了，得去修那个插件：

```
预设 ops-ptc 在册但挂载失败，无法顶替（同 id 已被占用）：<diagnostic 原文>
```

想看 debug 级（每轮对账的跳过原因），把宿主日志级别调到 debug。

## 7. 它不做什么（边界）

- **不修插件本身**。`dsh-ops` 读 `ctx.root` 崩了，本插件不会替它修；它只保证「预设不在时你能进去干活」。
- **不改会话数据**。会话日志里的 `agentPreset` 保持原样，所以真预设回来后语义完全对得上。
- **不去删别人的注册**。真预设在册但坏着时，本插件只告警——对方握着 release 闭包，硬删会互相踩。
- **不接管默认预设**。它只处理 `rules` 里点名的 id。

## 8. 排错手册

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 重启后会话仍然打不开，报 `Unknown agent preset: ops-ptc` | 插件没加载 | 查 `plugin_manager list_plugins` 里 `include:preset-fallback` 的 `fiberPhase` 是否为 `active` |
| 同上，且插件确实 active | 对账还没跑（默认等 4 秒）或来源预设也不在册 | 等几秒重试；确认 `ptc` 在册（`agentPresets.list()` 里有） |
| 日志出现 `register-failed: Duplicate agent preset: ops-ptc` | 真插件在本插件之后才注册，被占位抢了位 | 把本插件在 `bundles` 里再往后挪；或把 `settleMs` 调大 |
| 报 `agent-preset/invalid` 而不是 `not-found` | 占位挂载本身失败，已被自动撤销 | 看 warn 里的 `mount-broken` 原因；通常是借用的来源预设自己也起不来 |
| 插件配置改了不生效 | 改的是非 volatile 字段（本插件没有），或改完没触发 `loader/volatile-update` | 重启桌面端 |
| `plugin_manager` 里直接报 `Cannot find module '@deepseek-ai/schemastery'` | 从插件目录用外部 node 直接 import | 正常现象：宿主 Electron 用自己的解析器处理，外部 node 解析不到 |

## 9. 实现原理（技术参考）

### 9.1 用到的宿主契约

- `agentPresets.register(definition)`：只校验 `id` 非空 + 不重名，**不做 schema 校验**，返回 `release` 函数。挂载失败不抛错，只写进 `record.broken`。
- `agentPresets.diagnostic(record)`：`undefined` = 可用；字符串 = 坏掉的原因（多行合并）。内部会 `await this.owner.loader.await()` 等宿主 Loader 树 settle 后再复审一次。
- `agentPresets.definitions`：普通 `Map`（不是 `#private`），可读。
- `mountPreset(ctx, id, plugins)`：每次注册都会 `createScope()` + 新建 `PresetTree`，**同一份 plugins 列表可以被多次挂载**，所以「占位借用 `ptc` 的 plugins」不会和真 `ptc` 互干扰。

### 9.2 对账状态机

`lib/reconcile.js` 里 `reconcileEntry()` 的返回值：

| action | 含义 |
| --- | --- |
| `invalid-rule` | `target` 不是非空字符串 |
| `present` | 真预设在册且可用 |
| `present-broken` | 真预设在册但 `diagnostic` 有值 |
| `stand-in-kept` | 占位已在册（本插件自己挂的），本轮不动 |
| `stand-in` | 本轮新注册了占位，带 `release` |
| `no-source` | 来源预设一个都不在册 |
| `build-failed` | 来源预设的 `plugins` 不是非空数组 |
| `register-failed` | `register()` 抛错（最常见：Duplicate） |
| `mount-broken` | 注册成功但 `diagnostic` 有值 → **已自动撤销** |

`stand-in` 之后必须复核 `diagnostic`，这是硬要求：坏占位会把 resume 的错误从 `not-found` 变成 `invalid`，**更难排查**，不如不留。

### 9.3 为什么必须等宽限期

占位一旦抢先注册，真插件再注册就会撞 `Duplicate agent preset`，**反而永久挡住真预设**。所以：

- 绝不能在自己的 `apply()` 里立刻注册；
- 要等宿主把所有 bundle 插件都跑完（它们的预设注册都发生在启动阶段）；
- `bundles` 顺序上也把本插件排在提供者之后，双保险。

宽限期（`settleMs`）是第一道保险，`ensureGuard()`（见 9.6）是第二道 —— 即便真插件比宽限期还晚到（热重载插件、用户中途启用真插件），也能自动让位，不需要重启。

### 9.4 为什么监听 `loader/volatile-update` 而不是 `ctx.effect`

`createVolatile(value)` 返回的是 `Object.freeze({ get: () => current, [write]: … })`，**没有 subscribe**，`ctx.effect` 追踪不到 `.get()`。配置热更新的唯一信号是 `loader/volatile-update` 事件，且只派发给 owning fiber。

### 9.5 为什么用 `inject` 回调里的 child 读 registry

cordis 的 `ReflectService.store` 是**每个 context 一份**。服务注册在谁的 store 里，只有那个 context 的 `reflect` 读得到。本插件的外层 `ctx` 没注入 `agentPresets`，必须用 `ctx.inject(['agentPresets'], child => …)` 给的那个 `child`。

### 9.6 让位钩子（`guardRegister`）：为什么必须包 `registry.register`

只靠宽限期是不够的。考虑这条真实路径：

1. 启动时 dsh-ops 没加载（版本门禁 / API 不兼容）→ `ops-ptc` 缺席；
2. 宽限期到，本插件注册 `ops-ptc` 占位 → 会话能恢复了；
3. 过一会儿用户修好了 dsh-ops 并热重载，dsh-ops 调 `registry.register({ id: 'ops-ptc', ... })`；
4. `AgentPresetRegistry.register` 只校验「id 非空 + 不重名」，于是抛 `Duplicate agent preset: ops-ptc`；
5. dsh-ops 那边 `registerOpsPtcPreset` 是 **catch 住只 warn** 的（源码注释：the preset stays unavailable），所以它不会重试、也不会报错给用户；
6. 结果：**真预设永远上不了位**，工具面永远停在「降级占位」，直到下次重启。

这违背了用户要的「等能用了再继续用 ops」。所以 `apply()` 里给 `registry.register` 套一层：

```js
const original = registry.register
const wrapped = async function register(definition) {
  const id = definition && definition.id
  if (typeof id === 'string') await yieldId(id)   // 占着就让位
  return await original.call(this, definition)
}
registry.register = wrapped
```

`yieldId(id)` 在 `owned.has(id)` 时才动：撤 `release`、从 `owned`/`releases` 里删掉，然后原注册流程照常执行，真身顺利拿到 id。

三层保护：

- **只在自己占着的 id 上让位** —— 别的插件注册无关 id 时，原样转发，不做任何动作（有单测）。
- **卸载时原样还原** —— 且只在 `registry.register === wrapped` 时才还原，避免把别人后装的包装一起拆了。
- **拿不到写权限就降级** —— `registry.register = wrapped` 抛错（服务被冻结）时直接返回空还原函数，占位仍可用，只是让位要等重启。

### 9.7 让位之后旧会话怎么办

占位撤掉、真身顶上，是**同一个 id**，所以会话投影里的 `agentPreset: "ops-ptc"` 依然有效 —— `resolve()` 命中的从占位变成真身，会话不用改任何数据，下次 resume 就用到真 `ops_*` 工具面。

## 10. 目录结构与开发

```
dsh-preset-fallback/
├── lib/
│   ├── index.js         # cordis 插件本体：Config、apply、事件接线
│   └── reconcile.js     # 纯逻辑：chooseSource / buildStandIn / reconcileEntry
├── scaffold/
│   ├── test_reconcile.mjs   # 17 项纯逻辑单测
│   └── test_apply.mjs       # 11 项 apply 装配测试
├── cordis.patch.yml
├── package.json
├── README.md
├── INSTALL.txt              # 三步安装速查
├── 避坑指南.md              # 排错表 + 边界 + 限制
├── LICENSE                  # MIT
└── .gitignore
```

`version/`（历史归档）只保留在仓库，不打进 Release zip。

跑测试：

```bash
cd <插件目录>
node scaffold/test_reconcile.mjs   # 全部通过：17 项
node scaffold/test_apply.mjs       # 全部通过：11 项
node --check lib/index.js && node --check lib/reconcile.js
```

`test_apply.mjs` 会在临时目录复制 `lib/` 并给 `@deepseek-ai/schemastery` 建 junction —— 因为插件目录本身没有 `node_modules`（宿主会自己解析，但外部 node 不会）。profile 根目录取 `os.homedir()/.dsh/profiles/desktop`（跟随当前用户，无硬编码用户名）；若该目录下没有 `schemastery`，临时目录不会建链，随后 `import` 会因解析不到 `@deepseek-ai/schemastery` 而失败，请先在桌面端正常安装/启动一次以生成 profile 依赖。

## 11. 版本更新简介

| 版本 | 日期 | 一句话变更 |
| --- | --- | --- |
| v1.0.0 | 2026-11-23 | 首版。预设缺席时注册同 id 占位（借用 ptc 工具面），真预设回归后自动让位 |
| v1.1.0 | 2026-11-23 | 新增让位钩子：真插件晚到也能自动上位，不用重启；修正 settleMs=0 被吞、新增 present-broken 诊断 |
| v1.1.0 | 2026-12-29 | GitHub Release 首次发布（v1.1.0），功能同前；文档整理、脱敏与测试路径可移植化（插件代码零改动） |

## 12. 已知限制与安全说明

- **只在 resume 这一刻生效**。如果你在会话已经打开之后才把提供者插件弄挂，当前会话不受影响；下次打开才走兜底。
- **占位 ≠ 真预设**。`ops_*` 系列工具在占位期间不可用（工具面是 `ptc` 的）。这是「能干活」和「完整功能」之间的取舍。
- **不写任何凭据、不联网**。本插件只读写宿主内存里的预设注册表，不碰磁盘上的会话文件，不发网络请求。
- **`present-broken` 只能告警**。真预设在册但挂载失败时，id 被真插件占着，本插件无权也不应该顶替。


## 13. FAQ

**Q1：装完重启，老会话还是打不开？**
先按[排错手册](#8-排错手册)查：`plugin_manager list_plugins` 里 `include:preset-fallback` 的 `fiberPhase` 是否为 `active`；插件已 active 时，等超过 `settleMs`（默认 4 秒）再试，并确认来源预设（默认 `ptc`、`standard`）在册。

**Q2：插件会改我的会话文件或预设数据吗？**
不会。它只读写宿主内存里的预设注册表，不碰磁盘上的会话文件，也不改别人的注册。

**Q3：占位要顶多久？真插件修好后怎么办？**
占位一直顶到真插件回来。真插件热重载后会触发让位钩子自动上位；重启后真预设在启动阶段先注册，占位自然不会再挂（见[第 3 节](#3-本插件怎么解决)与 [9.6](#96-让位钩子guardregister为什么必须包-registryregister)）。

**Q4：占位期间 `ops_*` 工具为什么用不了？**
占位 ≠ 真预设，工具面借用的是来源预设（默认 `ptc`）的 plugins；这是「能恢复会话继续干活」和「完整功能」之间的取舍。

**Q5：`settleMs` 能设成 0 吗？**
不能。立即注册会抢在真插件前面，真插件再注册就撞 `Duplicate agent preset`，反而永久挡住真预设（详见 [9.3](#93-为什么必须等宽限期)）。

**Q6：为什么 `bundles` 里必须排在本插件要兜底的提供者之后？**
同样是为了避免占位抢位：排在提供者之后 + 宽限期是双保险；日志出现 `register-failed: Duplicate` 时就把本插件再往后挪或把 `settleMs` 调大。

**Q7：我有自己的预设插件容易挂，怎么让本插件也兜底？**
在配置的 `rules` 里加一条 `target`（要兜底的预设 id）和 `sources`（按优先级借用的预设列表），示例见[第 5 节](#5-配置项)。

**Q8：改了配置要重启吗？**
三个配置字段都是 `volatile`，宿主派发 `loader/volatile-update` 后立刻生效、不重启插件；若没生效，重启桌面端。

**Q9：日志里报 `Cannot find module '@deepseek-ai/schemastery'` 是插件坏了吗？**
不是。那是从插件目录用外部 node 直接 import 的现象——插件目录没有 `node_modules`，宿主 Electron 用自己的解析器处理（测试 `test_apply.mjs` 也是先给临时目录建 junction 才能跑）。

**Q10：插件联网吗？会保存 API Key / Token 吗？**
不联网、不写任何凭据；同上，只操作内存注册表。

**Q11：日志出现 `present-broken`，为什么本插件不顶上？**
真预设在册但挂载失败时，id 被真插件占着，本插件无权也不应该硬删别人的注册，只能告警；此时应去修那个提供者插件。

**Q12：会影响默认预设或别的预设吗？**
不会。只处理 `rules` 里点名的 id。

**Q13：怎么卸载？**
从 profile 的 `package.json` 里删掉 `dependencies` 和 `dsh.profile.bundles` 中的本插件条目，删除 `node_modules\@duma520\dsh-preset-fallback` junction 和插件目录，重启桌面端；内存里的占位注册随进程消失，本插件不落盘任何状态。

**Q14：支持 Linux / macOS 吗？**
插件代码是纯 JS、不依赖 Windows 专有 API，但本项目只在 Windows 上验证过；其它平台按同样的两步接线即可（junction 换成对应平台的符号链接）。

## 14. 贡献与许可

- 仓库：<https://github.com/duma520/dsh-preset-fallback> ；问题反馈：<https://github.com/duma520/dsh-preset-fallback/issues> 。
- 许可证：MIT，见仓库内 `LICENSE`。
- 开发/回归命令见[第 10 节](#10-目录结构与开发)：`npm test`、`npm run typecheck`。改动插件行为前请先跑通测试。
- 本包 `private: true`，不发布到 npm；发布形态为 GitHub Release zip（含 `INSTALL.txt`、`避坑指南.md`）与仓库源码。
