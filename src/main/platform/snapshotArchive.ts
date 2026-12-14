import { spawn } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, open, rm, symlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { app } from 'electron'
import * as tar from 'tar'

/** 固定使用随包 Zstandard，不查询系统 PATH。开发环境使用相同的资源文件。 */
export function snapshotZstd(): string {
  const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const executable = join(root, 'runtime', 'zstd.exe')
  if (!existsSync(executable)) throw new Error('内置 Zstandard 缺失，请重新安装启动器：' + executable)
  return executable
}

/** tar 容器由应用依赖处理，Zstandard 只负责流式压缩，避免依赖系统 tar。 */
export async function createModulesArchive(source: string, destination: string): Promise<void> {
  const child = spawn(snapshotZstd(), ['-q', '-3', '-T2', '-c'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (data: Buffer) => { stderr = (stderr + String(data)).slice(-2000) })
  const exit = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`内置 Zstandard 压缩失败（${code}）：${stderr}`)))
  })
  try {
    await Promise.all([
      pipeline(tar.c({
        cwd: source, portable: true, follow: false,
        onWriteEntry(entry) {
          if (entry.type === 'SymbolicLink' && entry.linkpath && isAbsolute(entry.linkpath)) {
            const target = resolve(entry.linkpath)
            const modules = resolve(source, 'node_modules')
            if (target !== modules && !target.startsWith(modules + sep)) {
              throw new Error('快照包含母版之外的目录链接：' + entry.path)
            }
            entry.linkpath = relative(dirname(resolve(source, entry.path)), target).split(sep).join('/')
          }
        }
      }, ['node_modules']), child.stdin),
      pipeline(child.stdout, createWriteStream(destination)),
      exit
    ])
  } catch (error) {
    child.kill()
    throw error
  }
}

/** 按文件头识别新 Zstandard 包；旧 gzip / tar 包由应用依赖直接解压。 */
export async function extractModulesArchive(source: string, destination: string): Promise<void> {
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
    for (const link of links) {
      await mkdir(dirname(link.path), { recursive: true })
      await rm(link.path, { recursive: true, force: true })
      await symlink(link.target, link.path, 'junction')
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
