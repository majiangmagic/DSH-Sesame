/**
 * 插件母版：初始化、状态查询、完整复制到目标 profile。
 * 每次实际启动前重建 node_modules，普通文件独立复制，不共享文件内容。
 * pnpm 的符号链接布局随目录一起复制。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { cp, copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { profileDir } from '../../platform/dshHome'
import { pluginBaseDir } from '../../platform/paths'
import { patchPathOf } from '../plugins/pluginState'
import {
  alignDisabledFlags,
  allRowIds,
  escapePlaceholder,
  insertRows,
  topLevelEntries
} from './sync'

/** 母版的初始化标记（放在母版目录里，跟着目录走，不依赖 settings 是否被清） */
const MARKER = '.sesame-base.json'

/**
 * 大目录操作的兜底上限。
 *
 * 476 MB / 3 万个文件正常十几秒到一分钟；但目标盘满、网络盘掉线、文件被占时
 * `cp` 可以一直不返回 —— 弹窗就永远停在"正在复制插件…"。超时后至少能把原因报出来。
 * 超时不等于取消（`cp` 不能中途取消），后台可能还在写；但界面不会无限等。
 */

/**
 * 同步时**跳过**的条目。
 *
 * · `node_modules` —— 单独整棵处理（每次完整复制）
 * · `*.lock` —— dsh 的 profile 写锁，跟着复制过去会让目标端以为有人在写
 * · `.sesame-*` —— 启动器自己的标记/指纹文件，属于目标端自己的状态
 */
function skipEntry(name: string): boolean {
  return name === 'node_modules' || name.endsWith('.lock') || name.startsWith('.sesame')
}

export type BaseSource = 'web' | 'desktop'

export interface BaseStatus {
  /** 母版目录的绝对路径（默认在数据根下） */
  dir: string
  /** 是否已完成初始化（用户选过基线） */
  initialized: boolean
  /** 当初从哪个 profile 导入的 */
  source: BaseSource | ''
  /** 初始化时间（ISO） */
  at: string
  /** 母版里的插件数量 */
  plugins: number
}

interface Marker {
  initialized: true
  source: BaseSource
  at: string
}

function readMarker(dir: string): Marker | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, MARKER), 'utf8')) as Partial<Marker>
    if (raw.initialized !== true) return null
    const source = raw.source === 'web' || raw.source === 'desktop' ? raw.source : null
    if (source === null || typeof raw.at !== 'string') return null
    return { initialized: true, source, at: raw.at }
  } catch {
    // 标记文件不存在 / 读不动 / 不是合法 JSON —— 都当成"没初始化"
    return null
  }
}

/** 母版里 `dependencies` 的条数（读不到算 0） */
export function basePluginCount(dir = pluginBaseDir()): number {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    return Object.keys(pkg.dependencies ?? {}).length
  } catch {
    return 0
  }
}

/** 母版当前状态。`initialized` 同时要求标记文件与 `package.json` 都在 —— 缺一个都算没初始化。 */
export function baseStatus(): BaseStatus {
  const dir = pluginBaseDir()
  const marker = readMarker(dir)
  const hasManifest = existsSync(join(dir, 'package.json'))
  return {
    dir,
    initialized: marker !== null && hasManifest,
    source: marker?.source ?? '',
    at: marker?.at ?? '',
    plugins: basePluginCount(dir)
  }
}

/**
 * 把某个 profile 的插件**真实复制**成母版（初始化用）。
 *
 * 这里刻意**不用硬链接**：母版之后会被 pnpm 写入（装/升/卸），硬链接会让母版的改动
 * 同时改到源 profile 上。初始化是一次性动作，多花十几秒换隔离。
 *
 * ⚠️ **必须异步复制**（`cp` 而不是 `cpSync`）：74 MB 的 node_modules 复制要十几秒，
 * 同步版本会把 Electron 主进程整个占住 —— 窗口在此期间完全不响应，用户点任何按钮都没反应
 * （表现出来就是"弹窗点了没动静"）。同一课在 `tarCreate` / 快照那边已经吃过一次。
 */
async function copyIntoBase(source: string, base: string): Promise<{ files: number }> {
  let files = 0
  /*
   * 整目录复制（而不是只挑那 5 个文件）：profile 里除了 package.json / lock / patch，
   * 还有 **dsh 自己写的目录** —— 实测 `plugin --profile <name>` 会在 profile 下建
   * `.plugin-manager`。只复制固定文件名会把这类状态丢掉，到了母版里 dsh 会认为是全新的。
   */
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (skipEntry(entry.name)) continue
    const from = join(source, entry.name)
    const to = join(base, entry.name)
    if (entry.isDirectory()) {
      await cp(from, to, { recursive: true })
    } else {
      await copyFile(from, to)
    }
    files += 1
  }
  const modules = join(source, 'node_modules')
  if (existsSync(modules)) {
    await cp(modules, join(base, 'node_modules'), { recursive: true, verbatimSymlinks: true })
    files += 1
  }
  return { files }
}

/**
 * 初始化母版：把 `source` 那个 profile 的插件搬进来，并写标记。
 *
 * 已经初始化过会直接返回现有状态 —— 不覆盖用户可能已经在母版里做过的改动。
 * 要重做请先手动删掉母版目录（或设置里换一个目录）。
 */
export async function initBaseFromProfile(
  source: BaseSource,
  onProgress: (text: string) => void = () => {}
): Promise<BaseStatus> {
  const base = pluginBaseDir()
  const existing = baseStatus()
  if (existing.initialized) {
    onProgress(`插件母版已初始化（来源 ${existing.source}，${existing.plugins} 个插件），跳过`)
    return existing
  }

  const from = profileDir(source)
  if (!existsSync(join(from, 'package.json'))) {
    throw new Error(`profile「${source}」不存在或还没有 package.json：${from}`)
  }

  onProgress(`正在把 ${source} 的插件复制到母版：${base}`)
  mkdirSync(base, { recursive: true })
  /*
   * 目录里可能有上次失败留下的半成品：先清空再复制，避免新旧混在一起。
   * 逐个删（而不是删掉整个目录再建）—— 母版本身可能是一个 junction，
   * 删掉链接不会删到用户指定的目标目录，但会留下一堆孤儿文件。
   */
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (entry.name === MARKER) continue // 标记文件本来就代表"已初始化"，走到这里说明要重做
    rmSync(join(base, entry.name), { recursive: true, force: true })
  }
  const copied = await copyIntoBase(from, base)

  const marker: Marker = { initialized: true, source, at: new Date().toISOString() }
  writeFileSync(join(base, MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')

  /*
   * ⚠️ **这里不修改插件包里的任何文件。**
   *
   * 母版里的插件必须是原始文件：从 npm 拉的、从 git 拉的，原样放着。启动器**只做复制**
   * （母版 → profiles/web / profiles/desktop），一个字节都不改写插件自己的 package.json。
   *
   * 曾经试过把插件的 `engines.dsh` / `@deepseek-ai/dsh*` 的 peer 范围改成 `*`，
   * 好让 dsh 的版本检查放行 —— 这条路已经撤掉：它会让插件看起来和发布出去的不一样，
   * 出问题时无法判断是插件本身坏了还是被我们改坏了。
   */

  const status = baseStatus()
  onProgress(`母版就绪：${status.plugins} 个插件（来源 ${source}，${copied.files} 项）`)
  return status
}

/**
 * 补丁层合并：以母版为基准，保留目标端**独有**的条目。
 *
 * 桌面端的 `cordis.patch.yml` 里有它自己首次启动写下的引导条目
 * （`ui-chat` / `ui-settings` / `ui-settings-account`）—— 整体覆盖等于让用户重走引导，
 * 所以只能"补缺 + 对齐启停"。这段规则与 `sync.ts` 的 `mergePatchEntries` 同源。
 */
function mergePatch(baseText: string, targetText: string): string {
  // `[]` 占位符后面接块式条目是非法 YAML，桌面端会直接起不来
  let next = escapePlaceholder(targetText)
  const present = allRowIds(next)
  const pendingRows: string[] = []

  for (const entry of topLevelEntries(baseText)) {
    if (entry.id === null) {
      for (const row of insertRows(entry.text)) {
        if (row.id === null || present.has(row.id)) continue
        present.add(row.id)
        pendingRows.push(row.text)
      }
      continue
    }
    if (present.has(entry.id)) continue
    present.add(entry.id)
    next = `${next.replace(/\s+$/, '')}\n${entry.text}\n`
  }

  if (pendingRows.length > 0) {
    next = `${next.replace(/\s+$/, '')}\n- insert:\n${pendingRows.join('\n')}\n`
  }

  return alignDisabledFlags(baseText, next).text
}

export interface CloneReport {
  target: BaseSource
  /** 复制的文件数 */
  files: number
  copied: number
  bytes: number
  /** 克隆后仍然缺失/损坏的顶层包（空 = 正常） */
  broken: string[]
}

/**
 * 母版 → 目标 profile。每次启动前调用。
 *
 * 每次都先移除目标 node_modules，再从母版完整克隆。
 * 所有磁盘统一异步复制，文件内容与母版独立。
 *
 * @throws 母版未初始化时抛出（调用方负责引导用户先选基线）
 */
export async function cloneBaseToProfile(
  target: BaseSource,
  onProgress: (text: string) => void = () => {}
): Promise<CloneReport> {
  const base = pluginBaseDir()
  const status = baseStatus()
  if (!status.initialized) {
    throw new Error('插件母版还没有初始化（尚未选择以 web 还是桌面端的插件为基线）')
  }

  const dest = profileDir(target)
  mkdirSync(dest, { recursive: true })

  const destModules = join(dest, 'node_modules')

  // 配置：整目录同步（与母版保持同一套插件描述；`cordis.patch.yml` 单独合并）
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (skipEntry(entry.name)) continue
    if (entry.name === 'cordis.patch.yml') continue // 单独合并，保留目标端独有条目
    const from = join(base, entry.name)
    const to = join(dest, entry.name)
    try {
      if (entry.isDirectory()) {
        await rm(to, { recursive: true, force: true })
        await cp(from, to, { recursive: true })
      } else {
        await copyFile(from, to)
      }
    } catch (cause) {
      throw new Error(`同步 ${entry.name} 失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  const basePatch = join(base, 'cordis.patch.yml')
  if (existsSync(basePatch)) {
    const targetPatch = patchPathOf(dest)
    const targetText = existsSync(targetPatch) ? readFileSync(targetPatch, 'utf8') : ''
    const baseText = readFileSync(basePatch, 'utf8')
    try {
      writeFileSync(targetPatch, mergePatch(baseText, targetText), 'utf8')
    } catch (cause) {
      throw new Error(`补丁层合并失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  // node_modules：整棵重建（含 .pnpm，否则符号链接会断）
  await rm(destModules, { recursive: true, force: true })
  const sourceModules = join(base, 'node_modules')
  const stats = { files: 0, copied: 0, bytes: 0 }

  if (existsSync(sourceModules)) {
    onProgress(`正在从母版完整复制插件到 ${target}…`)
    await cp(sourceModules, destModules, { recursive: true, verbatimSymlinks: true })
    stats.files = countFiles(destModules)
    stats.copied = stats.files
    stats.bytes = dirSize(destModules)
  }

  // 校验：每个顶层包（含 @scope 下的）必须能读到 package.json
  const broken = findBrokenPackages(destModules)
  if (broken.length > 0) throw new Error(`克隆后插件不完整：${broken.join('、')}`)

  onProgress(
    `已同步 ${target}：${stats.files} 个文件（独立复制 ${stats.copied}），` +
      `${Math.round(stats.bytes / 1024 / 1024)} MB`
  )
  return { target, ...stats, broken }
}

/** 递归统计文件数（跨盘复制后用，只为给出一个可读的进度数字） */
function countFiles(dir: string): number {
  let n = 0
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop() as string
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(join(current, entry.name))
      else n += 1
    }
  }
  return n
}

function dirSize(dir: string): number {
  let total = 0
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop() as string
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else {
        try {
          total += statSync(full).size
        } catch {
          // 读不到就跳过
        }
      }
    }
  }
  return total
}

/**
 * 找出 `node_modules` 里读不到 `package.json` 的包（含 `@scope/name` 两层）。
 *
 * **所有点开头的条目都跳过**：`.bin` / `.pnpm` / `.ignored` /
 * `.pnpm-workspace-state-v1.json` 之类是包管理器的元数据，不是插件包。
 * pnpm 会把被忽略的可选依赖放进 `.ignored`，那里没有 `package.json` ——
 * 以前只排除了 `.bin` 与 `.pnpm`，于是 `.ignored` 被当成"损坏的包"，
 * 在其他机器上直接把启动拦了下来（终端报"克隆后插件不完整：.ignored"）。
 * 真实 npm 包名不允许以点开头，所以这个判据不会漏掉真包。
 */
function findBrokenPackages(modulesDir: string): string[] {
  const broken: string[] = []
  let entries
  try {
    entries = readdirSync(modulesDir, { withFileTypes: true })
  } catch {
    return broken
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    if (entry.name.startsWith('@')) {
      // scope 目录：下钻一层才是真正的包
      const scopeDir = join(modulesDir, entry.name)
      let inner
      try {
        inner = readdirSync(scopeDir, { withFileTypes: true })
      } catch {
        broken.push(entry.name)
        continue
      }
      for (const pkg of inner) {
        if (!existsSync(join(scopeDir, pkg.name, 'package.json'))) broken.push(`${entry.name}/${pkg.name}`)
      }
      continue
    }
    if (!existsSync(join(modulesDir, entry.name, 'package.json'))) broken.push(entry.name)
  }
  return broken
}
