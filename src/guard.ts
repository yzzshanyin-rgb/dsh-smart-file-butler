import { constants, closeSync, fstatSync, openSync, read, readSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { ButlerError } from './types.js'
import type { FileRecord, Root } from './types.js'

type Entry = [string, 'directory' | 'file' | 'other' | 'error']
interface NativePaths {
  openChild(fd: number, name: string, directory: boolean): number
  descriptorPath(fd: number): string
  mountId(fd: number): bigint
  listChildren(fd: number, limit: number): Entry[] & { truncated: boolean }
}

const require = createRequire(import.meta.url)
const readChunk = promisify(read)
const HOME = realpathSync(homedir())
const SYSTEM_PATHS = [
  '/System', '/Library', '/Applications', '/Network', '/dev', '/proc', '/sys',
  '/bin', '/sbin', '/etc', '/usr', '/private', '/var', '/tmp', '/boot', '/root',
  '/run', '/opt', '/Users/Shared', join(HOME, 'Library'), join(HOME, '.local', 'share', 'Trash'),
]
export const excludedNames = [
  '.git', 'node_modules', '.venv', '.ssh', '.gnupg', '.aws', '.azure', '.kube',
  '.dsh', '.dsh-model', '.dsh-smart-file-butler', '.codex', '.agents', '.trash',
  '.env', '.npmrc', '.netrc', '.git-credentials', '.docker', '.config', '.password-store', 'lost+found',
] as const

export function within(parent: string, path: string) {
  const item = relative(parent, path)
  return item !== '..' && !item.startsWith(`..${sep}`) && !isAbsolute(item)
}

export function identity(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}`
}

export function fingerprint(stat: BigIntStats) {
  return `${identity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`
}

const reservedNames = /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/iu

export function parts(path: string, portable = false): string[] {
  const components = path === '' ? [] : path.split('/')
  if (components.some((name) => !name || name === '.' || name === '..' || name.includes('\0') ||
    (portable && (/[<>:"\\|?*\u0000-\u001f\u007f]/u.test(name) || /[. ]$/u.test(name) ||
      reservedNames.test(name) || Buffer.byteLength(name) > 255)))) {
    throw new ButlerError('SFB_PATH_ESCAPE', '相对路径包含非法路径分量。')
  }
  return components
}

export class Guard {
  readonly #native: NativePaths
  readonly #protectedPaths: string[]

  constructor(stateDir: string) {
    try {
      this.#native = require(`./native/path-${process.platform}-${process.arch}.node`) as NativePaths
    } catch {
      throw new ButlerError('SFB_PLATFORM_UNSUPPORTED', '找不到此平台的安全文件系统适配器。请在目标平台构建插件。')
    }
    const statePath = realpathSync(stateDir)
    const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(HOME, '.dsh')
    let canonicalDshHome = dshHome
    try {
      canonicalDshHome = realpathSync(dshHome)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.#protectedPaths = [
      ...SYSTEM_PATHS, statePath, canonicalDshHome,
    ].map((path) => path.normalize('NFC').toLowerCase())
  }

  #protected(path: string) {
    return this.#protectedPaths.some((parent) => within(parent, path.normalize('NFC').toLowerCase()))
  }

  excluded(root: Pick<Root, 'path' | 'exclude'>, path: string, includeHidden = false) {
    const components = parts(path)
    return this.#protected(join(root.path, ...components)) ||
      components.some((part) => {
        const lower = part.toLowerCase()
        return excludedNames.some((name) => lower === name) ||
          /^\.env\./u.test(lower) || /\.(?:pem|key|p12|pfx|kdbx)$/u.test(lower) ||
          (!includeHidden && part.startsWith('.'))
      }) ||
      root.exclude.some((pattern) =>
        matchesGlob(path, pattern) ||
        components.some((_, index) => matchesGlob(components.slice(0, index + 1).join('/'), pattern)))
  }

  authorize(path: string) {
    if (!isAbsolute(path)) throw new ButlerError('SFB_PATH_ESCAPE', '请输入目录的绝对路径。')
    const canonicalPath = realpathSync(path)
    if (canonicalPath === '/' || canonicalPath === HOME ||
        this.#protected(canonicalPath) ||
        within(canonicalPath.normalize('NFC').toLowerCase(), HOME.normalize('NFC').toLowerCase()) ||
        this.excluded({ path: '/', exclude: [] }, canonicalPath.slice(1), true)) {
      throw new ButlerError('SFB_PATH_ESCAPE', '请选择一个普通业务目录。系统目录、主目录及其上级目录不可授权。')
    }
    const fd = this.#openAbsolute(canonicalPath)
    try {
      return { path: canonicalPath, identity: identity(fstatSync(fd, { bigint: true })) }
    } finally {
      closeSync(fd)
    }
  }

  #verifyDescriptor(fd: number, expected: string) {
    const actual = this.#native.descriptorPath(fd)
    if (actual !== expected) {
      // macOS may report a canonically equivalent spelling for the same filename.
      if (process.platform === 'darwin' && actual.normalize('NFC') === expected.normalize('NFC')) return
      throw new ButlerError('SFB_PATH_ESCAPE', '目录或文件的位置发生变化，请重新扫描。')
    }
  }

  #openAbsolute(path: string) {
    let fd = openSync('/', constants.O_RDONLY | constants.O_DIRECTORY)
    try {
      for (const name of parts(path.slice(1))) {
        const child = this.#native.openChild(fd, name, true)
        closeSync(fd)
        fd = child
      }
      this.#verifyDescriptor(fd, path)
      return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }

  open(root: Root, path: string, directory: boolean) {
    const components = parts(path)
    if ((!components.length && !directory) || this.excluded(root, path, true)) {
      throw new ButlerError('SFB_PATH_ESCAPE', '该位置不在可读范围内。')
    }
    let fd = this.#openAbsolute(root.path)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (identity(stat) !== root.identity) {
        throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '授权目录已被替换，请重新授权。')
      }
      const mount = this.#native.mountId(fd)
      let expected = root.path
      for (const [index, name] of components.entries()) {
        const child = this.#native.openChild(fd, name, directory || index < components.length - 1)
        closeSync(fd)
        fd = child
        expected = join(expected, name)
        this.#verifyDescriptor(fd, expected)
        if (this.#native.mountId(fd) !== mount) {
          throw new ButlerError('SFB_CROSS_VOLUME_UNSUPPORTED', '跳过挂载于授权目录内的其他文件系统。')
        }
      }
      return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }

  list(root: Root, path: string, limit: number) {
    const fd = this.open(root, path, true)
    try {
      const before = fingerprint(fstatSync(fd, { bigint: true }))
      const result = this.#native.listChildren(fd, limit)
      this.#verifyDescriptor(fd, join(root.path, path))
      if (fingerprint(fstatSync(fd, { bigint: true })) !== before) {
        throw new ButlerError('SFB_FILE_CHANGED', '扫描期间目录内容发生变化，请重新扫描。', true)
      }
      return result
    } finally {
      closeSync(fd)
    }
  }

  inspect(root: Root, path: string, directory: boolean) {
    const fd = this.open(root, path, directory)
    try {
      const stat = fstatSync(fd, { bigint: true })
      const header = Buffer.alloc(32)
      const size = directory ? 0 : readSync(fd, header, 0, header.length, 0)
      this.#verifyDescriptor(fd, join(root.path, path))
      if (!directory && fingerprint(stat) !== fingerprint(fstatSync(fd, { bigint: true }))) {
        throw new ButlerError('SFB_FILE_CHANGED', '读取期间文件发生变化。', true)
      }
      return { stat, header: header.subarray(0, size) }
    } finally {
      closeSync(fd)
    }
  }

  verify(root: Root, file: FileRecord) {
    const fd = this.open(root, file.relativePath, false)
    try {
      if (fingerprint(fstatSync(fd, { bigint: true })) !== file.fingerprint) {
        throw new ButlerError('SFB_FILE_CHANGED', '文件已变化，请重新扫描。', true)
      }
    } finally {
      closeSync(fd)
    }
  }

  async hash(root: Root, file: FileRecord, signal: AbortSignal | undefined, check: () => void) {
    const fd = this.open(root, file.relativePath, false)
    const digest = createHash('sha256')
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (fingerprint(stat) !== file.fingerprint) {
        throw new ButlerError('SFB_FILE_CHANGED', '文件已变化，请重新扫描。', true)
      }
      const buffer = Buffer.allocUnsafe(64 * 1024)
      const capacity = BigInt(buffer.length)
      let remaining = stat.size
      while (remaining > 0n) {
        signal?.throwIfAborted()
        check()
        this.#verifyDescriptor(fd, join(root.path, file.relativePath))
        const length = remaining < capacity ? Number(remaining) : buffer.length
        const { bytesRead } = await readChunk(fd, buffer, 0, length, null)
        if (!bytesRead) throw new ButlerError('SFB_FILE_CHANGED', '哈希计算期间文件被截断。', true)
        remaining -= BigInt(bytesRead)
        digest.update(buffer.subarray(0, bytesRead))
      }
      signal?.throwIfAborted()
      this.#verifyDescriptor(fd, join(root.path, file.relativePath))
      if (fingerprint(fstatSync(fd, { bigint: true })) !== file.fingerprint) {
        throw new ButlerError('SFB_FILE_CHANGED', '哈希计算期间文件发生变化。', true)
      }
      return digest.digest('hex')
    } finally {
      closeSync(fd)
    }
  }
}
