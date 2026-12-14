import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { lstat, mkdir, open, readlink, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { app } from 'electron'
import * as tar from 'tar'
import type { SnapshotModuleLink } from '@shared/types/snapshots'

function systemTar(): string {
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR
  const candidates = windowsRoot ? [join(windowsRoot, 'System32', 'tar.exe')] : []
  const executable = candidates.find((candidate) => existsSync(candidate))
  if (!executable) throw new Error('找不到 Windows 自带的 tar.exe，无法创建插件快照。')
  return executable
}

function waitForExit(child: ReturnType<typeof spawn>, name: string, getStderr: () => string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${name}失败（退出码 ${code ?? signal}）：${getStderr()}`))
    })
  })
}

/** 固定使用随包 Zstandard，不查询系统 PATH。开发环境使用相同的资源文件。 */
export function snapshotZstd(): string {
  const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const executable = join(root, 'runtime', 'zstd.exe')
  if (!existsSync(executable)) throw new Error('内置 Zstandard 缺失，请重新安装启动器：' + executable)
  return executable
}

async function listArchiveEntries(
  modulesRoot: string
): Promise<{ entries: string[]; links: SnapshotModuleLink[] }> {
  const entries = ['node_modules']
  const links: SnapshotModuleLink[] = []
  const visit = async (directory: string, relativePath: string): Promise<void> => {
    const names = (await readdir(directory)).sort()
    for (const name of names) {
      const fullPath = join(directory, name)
      const linkPath = relativePath ? `${relativePath}/${name}` : name
      const metadata = await lstat(fullPath)
      if (metadata.isSymbolicLink()) {
        const rawTarget = await readlink(fullPath)
        const targetPath = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(dirname(fullPath), rawTarget)
        const targetRelative = relative(modulesRoot, targetPath)
        if (targetRelative === '..' || targetRelative.startsWith(`..${sep}`) || isAbsolute(targetRelative)) {
          throw new Error(`快照包含 node_modules 之外的目录链接：${linkPath}`)
        }
        let targetType: SnapshotModuleLink['type'] = 'file'
        try {
          if ((await stat(targetPath)).isDirectory()) targetType = 'junction'
        } catch {
          // Preserve dangling file links as file links.
        }
        links.push({
          path: linkPath,
          target: targetRelative.split(sep).join('/'),
          type: targetType
        })
        continue
      }

      const archivePath = `node_modules/${linkPath}`
      entries.push(archivePath)
      if (metadata.isDirectory()) await visit(fullPath, linkPath)
    }
  }
  await visit(modulesRoot, '')
  return { entries, links }
}

/** Windows tar.exe 生成归档流，随包 Zstandard 负责压缩。 */
export async function createModulesArchive(source: string, destination: string): Promise<SnapshotModuleLink[]> {
  const tarPath = systemTar()
  const zstdPath = snapshotZstd()
  const modulesRoot = join(source, 'node_modules')
  const { entries, links } = await listArchiveEntries(modulesRoot)
  const entriesFile = `${destination}.${randomUUID()}.entries`
  await writeFile(entriesFile, `${entries.join('\0')}\0`)

  const tarChild = spawn(tarPath, ['-C', source, '-cf', '-', '--no-recursion', '--null', '-T', entriesFile], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  })
  const zstdChild = spawn(zstdPath, ['-q', '-3', '-T0', '-c'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  })
  let tarStderr = ''
  let zstdStderr = ''
  tarChild.stderr.on('data', (data: Buffer) => { tarStderr = (tarStderr + String(data)).slice(-2000) })
  zstdChild.stderr.on('data', (data: Buffer) => { zstdStderr = (zstdStderr + String(data)).slice(-2000) })
  try {
    await Promise.all([
      pipeline(tarChild.stdout, zstdChild.stdin),
      pipeline(zstdChild.stdout, createWriteStream(destination)),
      waitForExit(tarChild, 'Windows tar.exe 打包', () => tarStderr),
      waitForExit(zstdChild, '内置 Zstandard 压缩', () => zstdStderr)
    ])
    return links
  } catch (error) {
    tarChild.kill()
    zstdChild.kill()
    throw error
  } finally {
    await rm(entriesFile, { force: true })
  }
}

/** 按文件头识别新 Zstandard 包；旧 gzip / tar 包由应用依赖直接解压。 */
export async function extractModulesArchive(
  source: string,
  destination: string,
  savedLinks: SnapshotModuleLink[] = []
): Promise<void> {
  const handle = await open(source, 'r')
  const magic = Buffer.alloc(4)
  try { await handle.read(magic, 0, 4, 0) } finally { await handle.close() }
  const links: Array<{ path: string; target: string }> = []
  const options: tar.TarOptionsWithAliasesAsyncNoFile = {
    cwd: destination, strict: true,
    filter(name, entry) {
      if ('type' in entry && entry.type === 'SymbolicLink' && process.platform === 'win32') {
        const path = resolve(destination, name)
        const original = entry.linkpath ?? ''
        // 旧 Windows 包可能记录原母版的绝对 junction，按 node_modules 锚点重定位。
        const normalized = original.replace(/\\/g, '/')
        const anchor = normalized.indexOf('/node_modules/')
        const target = isAbsolute(original) && anchor >= 0
          ? resolve(destination, normalized.slice(anchor + 1))
          : resolve(dirname(path), original)
        const modules = resolve(destination, 'node_modules')
        if (!path.startsWith(modules + sep) || (target !== modules && !target.startsWith(modules + sep))) {
          throw new Error('快照目录链接超出恢复范围：' + name)
        }
        links.push({ path, target })
        return false
      }
      return true
    }
  }
  const restoreLinks = async (): Promise<void> => {
    const modulesRoot = resolve(destination, 'node_modules')
    const allLinks = [
      ...links.map((link) => ({ path: link.path, target: link.target, type: 'junction' as const })),
      ...savedLinks
    ]
    for (const link of allLinks) {
      const linkPath = resolve(modulesRoot, link.path)
      const targetPath = resolve(modulesRoot, link.target)
      const relativeLink = relative(modulesRoot, linkPath)
      const relativeTarget = relative(modulesRoot, targetPath)
      if (
        relativeLink === '..' || relativeLink.startsWith(`..${sep}`) || isAbsolute(relativeLink) ||
        relativeTarget === '..' || relativeTarget.startsWith(`..${sep}`) || isAbsolute(relativeTarget)
      ) {
        throw new Error(`快照目录链接超出恢复范围：${link.path}`)
      }
      await mkdir(dirname(linkPath), { recursive: true })
      await rm(linkPath, { recursive: true, force: true })
      await symlink(targetPath, linkPath, link.type)
    }
  }
  if (magic.readUInt32LE(0) !== 0xfd2fb528) {
    await tar.x({ ...options, file: source })
    await restoreLinks()
    return
  }
  const child = spawn(snapshotZstd(), ['-q', '-d', '-c', source], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (data: Buffer) => { stderr = (stderr + String(data)).slice(-2000) })
  const exit = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`内置 Zstandard 解压失败（${code}）：${stderr}`)))
  })
  try {
    await Promise.all([pipeline(child.stdout, tar.x(options)), exit])
    await restoreLinks()
  } catch (error) {
    child.kill()
    throw error
  }
}
