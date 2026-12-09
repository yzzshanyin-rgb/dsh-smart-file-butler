import { accessSync, constants, closeSync, fstatSync, openSync, read, readSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { readMetadata } from './metadata.js'
import { ButlerError, errorCode } from './types.js'
import type { FileRecord, Operation, Root } from './types.js'

type Entry = [string, 'directory' | 'file' | 'other' | 'error']
interface NativePaths {
  openChild(fd: number, name: string, directory: boolean): number
  descriptorPath(fd: number): string
  mountId(fd: number): bigint
  tryLock(fd: number, shared: boolean): boolean
  listChildren(fd: number, limit: number): Entry[] & { truncated: boolean }
}

export interface RootCapability {
  platform: NodeJS.Platform
  arch: string
  readable: boolean
  canPreview: boolean
  canExecute: boolean
  code?: string
  volume?: { filesystem: string; caseSensitive: boolean | null; local: boolean; removable: boolean; readOnly: boolean }
  sandbox?: boolean
  filesystemWritable?: boolean
}

const require = createRequire(import.meta.url)
const readChunk = promisify(read)
const HOME = realpathSync(homedir())
const helper = fileURLToPath(new URL(`./native/move-${process.platform}-${process.arch}`, import.meta.url))
const helperFailure = new Map<number, [string, string]>([
  [1, ['SFB_FILE_CHANGED', '执行前文件或目录发生了变化。']],
  [2, ['SFB_TARGET_EXISTS', '目标已存在，文件已保留在原处。']],
  [3, ['SFB_PERMISSION_DENIED', '系统拒绝此次操作。']],
  [4, ['SFB_PLATFORM_UNSUPPORTED', '文件系统缺少安全移动能力。']],
  [5, ['SFB_CROSS_VOLUME_UNSUPPORTED', '禁止跨卷移动。']],
  [6, ['SFB_NEEDS_RECOVERY', '移动结果待核实，请打开异常恢复。']],
  [7, ['SFB_SANDBOX_UNAVAILABLE', '当前 macOS 宿主禁止启用写入沙箱，仅可扫描和预览。']],
  [8, ['SFB_SANDBOX_SETUP_FAILED', '写入沙箱配置或自检失败，仅可扫描和预览。']],
  [9, ['SFB_INVALID_TARGET', '目标路径超出安全移动所支持的长度或层级。']],
])

export function canMove() {
  if (process.platform !== 'darwin') return false
  try {
    accessSync(helper, constants.X_OK)
    return true
  } catch {
    return false
  }
}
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
  #hashing = 0
  readonly #hashWaiters: Array<() => void> = []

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
    let canonicalPath: string
    try { canonicalPath = realpathSync(path) } catch (error) {
      const code = errorCode(error)
      throw new ButlerError(code, code === 'SFB_SOURCE_NOT_FOUND' ? '找不到所选目录。' : '无法访问所选目录。', true)
    }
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

  #verifyDescriptor(fd: number, expected: string, fileRoot?: Root) {
    const actual = this.#native.descriptorPath(fd)
    if (actual !== expected) {
      // macOS may report a canonically equivalent spelling for the same filename.
      if (process.platform === 'darwin' && actual.normalize('NFC') === expected.normalize('NFC')) return
      if (fileRoot && process.platform === 'darwin' && this.#verifyHardLink(fileRoot, fd, actual, expected)) return
      throw new ButlerError('SFB_PATH_ESCAPE', '目录或文件的位置发生变化，请重新扫描。')
    }
  }

  #verifyHardLink(root: Root, fd: number, actual: string, expected: string) {
    // APFS may report another spelling of a hard link. Require the alias to
    // also be authorized and re-open the requested name via its pinned parent.
    const stat = fstatSync(fd, { bigint: true })
    if (stat.nlink < 2n || !within(root.path, actual) || this.excluded(root, relative(root.path, actual), true)) return false
    const parentPath = dirname(expected)
    const parent = this.open(root, relative(root.path, parentPath), true)
    try {
      const current = this.#native.openChild(parent, basename(expected), false)
      try {
        this.#verifyDescriptor(parent, parentPath)
        return identity(stat) === identity(fstatSync(current, { bigint: true })) &&
          this.#native.mountId(current) === this.#native.mountId(parent)
      } finally {
        closeSync(current)
      }
    } finally {
      closeSync(parent)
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
        const isDirectory = directory || index < components.length - 1
        const child = this.#native.openChild(fd, name, isDirectory)
        closeSync(fd)
        fd = child
        expected = join(expected, name)
        this.#verifyDescriptor(fd, expected, isDirectory ? undefined : root)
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
      this.#verifyDescriptor(fd, join(root.path, path), directory ? undefined : root)
      if (!directory && fingerprint(stat) !== fingerprint(fstatSync(fd, { bigint: true }))) {
        throw new ButlerError('SFB_FILE_CHANGED', '读取期间文件发生变化。', true)
      }
      return { stat, header: header.subarray(0, size) }
    } finally {
      closeSync(fd)
    }
  }

  lock(path: string, shared = false) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
          (process.getuid && info.uid !== process.getuid())) {
        throw new ButlerError('SFB_STATE_UNSAFE', '操作锁必须是当前用户的私有文件。')
      }
      if (this.#native.tryLock(fd, shared)) return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
    closeSync(fd)
    return undefined
  }

  status(root: Root, path: string) {
    const fd = this.open(root, path, false)
    try {
      return fingerprint(fstatSync(fd, { bigint: true }))
    } finally {
      closeSync(fd)
    }
  }

  capability(root: Root): RootCapability {
    const result: RootCapability = {
      platform: process.platform, arch: process.arch, readable: false, canPreview: false, canExecute: false,
    }
    try {
      const fd = this.open(root, '', true)
      try {
        result.readable = result.canPreview = true
        if (!canMove()) return { ...result, code: 'SFB_PLATFORM_UNSUPPORTED' }
        const probe = spawnSync(helper, ['--probe', root.path], {
          stdio: ['ignore', 'pipe', 'ignore', fd], encoding: 'utf8', timeout: 3000, maxBuffer: 1024,
        })
        const fields = /^(\w+) (-1|0|1) ([01]) ([01]) ([01]) ([01]) ([01])$/u.exec(probe.stdout?.trim() ?? '')
        if (fields) {
          const [, filesystem, sensitive, local, removable, readOnly, writable, sandbox] = fields
          result.volume = {
            filesystem: filesystem!, caseSensitive: sensitive === '-1' ? null : sensitive === '1',
            local: local === '1', removable: removable === '1', readOnly: readOnly === '1',
          }
          result.sandbox = sandbox === '1'
          result.filesystemWritable = writable === '1'
        }
        if (probe.status !== 0 || !fields || !result.sandbox) {
          return { ...result, code: helperFailure.get(probe.status ?? -1)?.[0] ?? 'SFB_SANDBOX_SETUP_FAILED' }
        }
        return root.allowWrite ? { ...result, canExecute: true } : { ...result, code: 'SFB_READ_ONLY_ROOT' }
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      return { ...result, code: errorCode(error) }
    }
  }

  async move(root: Root, operation: Operation, lock: number) {
    if (!root.allowWrite) throw new ButlerError('SFB_READ_ONLY_ROOT', '此目录为只读授权。')
    if (!canMove()) throw new ButlerError('SFB_PLATFORM_UNSUPPORTED', '当前平台只允许分析与预览。')
    const { source, target } = operation
    if (!target || !parts(target, true).length || target === source ||
        this.excluded(root, source, true) || this.excluded(root, target, true)) {
      throw new ButlerError('SFB_PATH_ESCAPE', '源或目标超出授权范围。')
    }

    const rootFd = this.open(root, '', true)
    try {
      const sourceFd = this.open(root, source, false)
      try {
        const before = fingerprint(fstatSync(sourceFd, { bigint: true }))
        if (before !== operation.fingerprint) {
          throw new ButlerError('SFB_FILE_CHANGED', '原文件已变化，请重新扫描。', true)
        }
        const status = await new Promise<number | null>((done) => {
          const child = spawn(helper, [root.path, source, target, before], {
            stdio: ['ignore', 'ignore', 'ignore', rootFd, sourceFd, lock],
          })
          const kill = setTimeout(() => child.kill('SIGKILL'), 30_000)
          // `close` also follows a spawn error. Keep the lock and descriptors
          // alive until the process has stopped, even if it missed its timeout.
          child.on('error', () => {})
          child.once('close', (code) => {
            clearTimeout(kill)
            done(code)
          })
        })
        if (status === 0) {
          try {
            const after = this.status(root, target)
            if (sameAfterMove(before, after)) return after
          } catch {
            // A successful syscall without a verified final state is unresolved.
          }
        } else {
          const failure = helperFailure.get(status ?? -1)
          if (failure) throw new ButlerError(...failure)
        }
        throw new ButlerError('SFB_NEEDS_RECOVERY', '无法核实移动结果，请查阅操作记录。')
      } finally {
        closeSync(sourceFd)
      }
    } finally {
      closeSync(rootFd)
    }
  }

  verify(root: Root, file: FileRecord) {
    if (this.status(root, file.relativePath) !== file.fingerprint) {
      throw new ButlerError('SFB_FILE_CHANGED', '文件已变化，请重新扫描。', true)
    }
  }

  metadata(root: Root, file: FileRecord, excerpt = false) {
    const fd = this.open(root, file.relativePath, false)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (fingerprint(stat) !== file.fingerprint) {
        throw new ButlerError('SFB_FILE_CHANGED', '文件已变化，请重新扫描。', true)
      }
      const size = Number(stat.size)
      const metadata = readMetadata(file.extension, {
        size,
        read: (offset, requested) => {
          if (offset < 0 || !Number.isSafeInteger(offset) || offset >= size || requested <= 0) return Buffer.alloc(0)
          const length = Math.min(requested, size - offset, 1024 * 1024)
          this.#verifyDescriptor(fd, join(root.path, file.relativePath), root)
          const buffer = Buffer.alloc(length)
          return buffer.subarray(0, readSync(fd, buffer, 0, length, offset))
        },
      }, excerpt)
      this.#verifyDescriptor(fd, join(root.path, file.relativePath), root)
      if (fingerprint(fstatSync(fd, { bigint: true })) !== file.fingerprint) {
        throw new ButlerError('SFB_FILE_CHANGED', '读取元数据期间文件发生变化。', true)
      }
      return metadata
    } finally {
      closeSync(fd)
    }
  }

  async hash(root: Root, file: FileRecord, signal: AbortSignal | undefined, check: () => void) {
    if (this.#hashing < 2) this.#hashing++
    else await new Promise<void>((resolve) => { this.#hashWaiters.push(resolve) })
    try {
      signal?.throwIfAborted()
      check()
      return await this.#hashFile(root, file, signal, check)
    } finally {
      const next = this.#hashWaiters.shift()
      if (next) next()
      else this.#hashing--
    }
  }

  async #hashFile(root: Root, file: FileRecord, signal: AbortSignal | undefined, check: () => void) {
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
        this.#verifyDescriptor(fd, join(root.path, file.relativePath), root)
        const length = remaining < capacity ? Number(remaining) : buffer.length
        const { bytesRead } = await readChunk(fd, buffer, 0, length, null)
        if (!bytesRead) throw new ButlerError('SFB_FILE_CHANGED', '哈希计算期间文件被截断。', true)
        remaining -= BigInt(bytesRead)
        digest.update(buffer.subarray(0, bytesRead))
      }
      signal?.throwIfAborted()
      this.#verifyDescriptor(fd, join(root.path, file.relativePath), root)
      if (fingerprint(fstatSync(fd, { bigint: true })) !== file.fingerprint) {
        throw new ButlerError('SFB_FILE_CHANGED', '哈希计算期间文件发生变化。', true)
      }
      return digest.digest('hex')
    } finally {
      closeSync(fd)
    }
  }
}

// Rename updates ctime while preserving identity, mtime and birth time.
export function sameAfterMove(before: string, after: string) {
  const old = before.split(':')
  const current = after.split(':')
  return old.length === 6 && current.length === 6 &&
    old.every((part, index) => index === 4 || part === current[index])
}
