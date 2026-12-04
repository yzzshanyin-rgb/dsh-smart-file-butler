import { createHash, randomUUID } from 'node:crypto'
import { extname, posix } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { suggestWithAI, suggestionEndpoint } from './ai.js'
import { classify, contentClassification, matches, validateRules } from './classification.js'
import { fingerprint, Guard, identity } from './guard.js'
import { Operations } from './operations.js'
import { planFor } from './plans.js'
import { Store } from './store.js'
import { ButlerError, errorCode } from './types.js'
import type { FileRecord, Log, PlanOptions, Root, Scan, Settings } from './types.js'

interface ScanOptions {
  recursive?: boolean
  maxDepth?: number
  includeHidden?: boolean
  computeHash?: boolean
}

interface Job {
  controller: AbortController
  finished: Promise<void>
}

export class Butler {
  readonly operations: Operations
  readonly #store: Store
  readonly #guard: Guard
  readonly #jobs = new Map<string, Job>()
  readonly #active = new Set<Promise<unknown>>()
  #closed = false

  constructor(readonly config: Settings, readonly log: Log = () => {}) {
    this.#store = new Store(config.stateDir)
    try {
      this.#guard = new Guard(this.#store.path)
      this.operations = new Operations(this.#store, this.#guard, config.planTtlSeconds, config.historyRetentionDays, log)
    } catch (error) {
      this.#store.close()
      throw error
    }
  }

  roots(model = false) {
    return this.#store.roots().filter((root) => !model || root.shareMetadata).map((root) => model
      ? { id: root.id, maxDepth: root.maxDepth }
      : root)
  }

  authorize(path: string, maxDepth = this.config.maxDepth, exclude: string[] = [], shareMetadata = false, allowWrite = false) {
    this.#validateRootSettings(maxDepth, exclude)
    const bound = this.#guard.authorize(path)
    if (this.#store.roots().some((root) => root.path === bound.path)) {
      throw new ButlerError('SFB_ROOT_EXISTS', '目录已授权。可在目录设置中调整。')
    }
    const root: Root = { ...bound, id: randomUUID(), maxDepth, exclude, shareMetadata, allowWrite, revision: randomUUID() }
    this.#store.addRoot(root)
    return root
  }

  updateRoot(id: string, options: Pick<Root, 'maxDepth' | 'exclude' | 'shareMetadata' | 'allowWrite'>) {
    const root = this.#root(id)
    this.#validateRootSettings(options.maxDepth, options.exclude)
    const result = { ...root, ...options, revision: randomUUID() }
    this.#store.updateRoot(result)
    return result
  }

  #validateRootSettings(maxDepth: number, exclude: string[]) {
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > this.config.maxDepth ||
      exclude.length > 100 || exclude.some((pattern) => !pattern || pattern.length > 255 || pattern.includes('\0'))) {
      throw new ButlerError('SFB_INVALID_CONFIG', '请检查目录深度和排除规则。')
    }
  }

  revoke(rootId: string) {
    return this.#store.revoke(rootId)
  }

  setRules(input: unknown) {
    const rules = validateRules(input)
    this.#store.setRules(rules)
    return rules
  }

  rules() {
    return this.#store.rules()
  }

  overview(rootId: string) {
    this.#root(rootId)
    const scans = this.#store.scans(rootId)
    return {
      scans,
      plans: this.#store.plans(rootId).map(({ operations, ...plan }) => ({
        ...plan, total: operations.length,
        conflicts: operations.filter((operation) => operation.conflict).length,
        batchId: this.#store.planForBatch(plan.id)?.id,
      })),
      history: this.#store.history(0, 1, rootId),
    }
  }

  history(offset = 0, limit = 25, rootId?: string, model = false) {
    return this.#store.history(offset, limit, rootId, model)
  }

  batch(id: string, offset = 0, limit = 25, model = false) {
    const batch = this.operations.batch(id)
    if (model) this.#root(batch.rootId, true)
    return { ...batch, entries: this.#store.journal(id, offset, limit) }
  }

  undoPreview(batchId: string, model = false) {
    const batch = this.operations.batch(batchId)
    if (model) this.#root(batch.rootId, true)
    return this.operations.undoPreview(batchId)
  }

  #root(id: string, model = false) {
    const root = this.#store.root(id)
    if (!root || (model && !root.shareMetadata)) {
      throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录未授权或未开启模型元数据访问。')
    }
    return root
  }

  #unchanged(root: Root, model = false) {
    const current = this.#root(root.id, model)
    if (current.revision !== root.revision) {
      throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录授权已变化，请重新扫描。')
    }
  }

  #scan(id: string, model = false) {
    const scan = this.#store.scan(id)
    if (!scan) throw new ButlerError('SFB_SCAN_NOT_FOUND', '扫描记录不存在。')
    const root = this.#root(scan.rootId, model)
    return { scan, root }
  }

  #readyScan(id: string, model: boolean) {
    const run = this.#scan(id, model)
    if (run.scan.status !== 'completed' && run.scan.status !== 'partial') {
      throw new ButlerError('SFB_SCAN_NOT_READY', '需要已完成的扫描结果。', true)
    }
    return run
  }

  status(id: string, model = false, offset = 0, limit = 0) {
    const { scan } = this.#scan(id, model)
    return { ...scan, entries: limit > 0 ? this.#store.page(id, offset, limit) : [] }
  }

  startScan(rootId: string, options: ScanOptions = {}, model = false) {
    if (this.#closed) throw new ButlerError('SFB_CANCELLED', '插件正在卸载。')
    const root = this.#root(rootId, model)
    if (options.maxDepth !== undefined && (!Number.isSafeInteger(options.maxDepth) || options.maxDepth < 0)) {
      throw new ButlerError('SFB_INVALID_CONFIG', '最大深度需要为非负整数。')
    }
    const scan: Scan = {
      id: randomUUID(), rootId, status: 'pending', startedAt: Date.now(),
      files: 0, directories: 0, skipped: 0, failed: 0, warnings: [], limited: false,
    }
    this.#store.addScan(scan)
    this.log('debug', 'scan-start', { scanId: scan.id })
    const controller = new AbortController()
    const finished = setImmediate().then(() => this.#scanFiles(scan, root, options, model, controller.signal))
      .finally(() => this.#jobs.delete(scan.id))
    // Status is persisted for callers that only poll by ID.
    void finished.catch(() => {})
    this.#jobs.set(scan.id, { controller, finished })
    return { ...scan }
  }

  cancelScan(id: string, model = false) {
    const { scan } = this.#scan(id, model)
    if (scan.status !== 'pending' && scan.status !== 'running') return false
    const requested = this.#store.requestCancel(id)
    this.#jobs.get(id)?.controller.abort()
    return requested
  }

  async waitForScan(id: string) {
    await this.#jobs.get(id)?.finished
    return this.status(id)
  }

  async #scanFiles(scan: Scan, root: Root, options: ScanOptions, model: boolean, signal: AbortSignal) {
    const maxDepth = options.recursive === false ? 0 : Math.min(options.maxDepth ?? root.maxDepth, root.maxDepth)
    const batch: FileRecord[] = []
    let heartbeat = scan.startedAt
    let visited = 0
    const warn = (path: string, code: string) => {
      scan.failed++
      if (scan.warnings.length < 100) scan.warnings.push({ path, code })
    }
    const check = () => {
      signal.throwIfAborted()
      this.#unchanged(root, model)
      if (this.#store.cancelled(scan.id)) throw new ButlerError('SFB_CANCELLED', '扫描已取消。')
      if (Date.now() - heartbeat > 10_000) {
        this.#store.heartbeat(scan.id)
        heartbeat = Date.now()
      }
    }
    const flush = () => this.#store.saveProgress(scan, batch.splice(0))
    const visit = async (directory: string, depth: number): Promise<void> => {
      check()
      const entries = this.#guard.list(root, directory, this.config.maxFiles - visited)
      if (entries.truncated) scan.limited = true
      entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      for (const [name, kind] of entries) {
        if (visited === this.config.maxFiles) {
          scan.limited = true
          break
        }
        if (++visited % 64 === 0) {
          flush()
          await setImmediate()
          check()
        }
        const path = posix.join(directory, name)
        if (kind === 'error') {
          warn(directory, 'SFB_ENTRY_UNREADABLE')
          continue
        }
        if (kind === 'other' || this.#guard.excluded(root, path, options.includeHidden)) {
          scan.skipped++
          continue
        }
        let record: FileRecord
        try {
          const { stat, header } = this.#guard.inspect(root, path, kind === 'directory')
          record = {
            id: randomUUID(), relativePath: path, kind, name, extension: extname(name).slice(1).toLowerCase(),
            size: kind === 'file' ? Number(stat.size) : 0, identity: identity(stat), fingerprint: fingerprint(stat),
            modifiedAt: Number(stat.mtimeNs / 1_000_000n), scannedAt: Date.now(),
            createdAt: stat.birthtimeNs > 0n ? Number(stat.birthtimeNs / 1_000_000n) : null,
            classification: kind === 'file' ? classify(name, header) : null,
          }
          if (options.computeHash && kind === 'file') {
            record.sha256 = await this.#guard.hash(root, record, signal, check)
            check()
          }
        } catch (error) {
          check()
          warn(path, errorCode(error))
          continue
        }
        batch.push(record)
        if (kind === 'file') scan.files++
        else {
          scan.directories++
          if (depth < maxDepth) {
            try {
              await visit(path, depth + 1)
            } catch (error) {
              check()
              warn(path, errorCode(error))
            }
          }
        }
      }
    }

    scan.status = 'running'
    try {
      check()
      flush()
      await visit('', 0)
      check()
      scan.status = scan.failed || scan.limited ? 'partial' : 'completed'
    } catch (error) {
      if (signal.aborted || errorCode(error) === 'SFB_CANCELLED' || !this.#store.root(root.id)) scan.status = 'cancelled'
      else {
        warn('', errorCode(error))
        scan.status = scan.files || scan.directories ? 'partial' : 'failed'
      }
    }
    scan.finishedAt = Date.now()
    flush()
    this.log(scan.status === 'failed' ? 'error' : scan.status === 'partial' ? 'warn' : 'info', 'scan-finished', {
      scanId: scan.id, status: scan.status, files: scan.files, failed: scan.failed, skipped: scan.skipped,
    })
  }

  #track<T>(promise: Promise<T>) {
    this.#active.add(promise)
    void promise.finally(() => this.#active.delete(promise)).catch(() => {})
    return promise
  }

  duplicates(id: string, minSize = 0, maxGroups = 25, model = false, signal?: AbortSignal) {
    return this.#track(this.#duplicates(id, minSize, maxGroups, model, signal))
  }

  async #duplicates(id: string, minSize: number, maxGroups: number, model: boolean, signal?: AbortSignal) {
    const { root } = this.#readyScan(id, model)
    const sizes = new Map<number, FileRecord[]>()
    for (const file of this.#store.entries(id, true)) {
      if (file.size < minSize) continue
      const group = sizes.get(file.size) ?? []
      group.push(file)
      sizes.set(file.size, group)
    }
    const hashes = new Map<string, FileRecord[]>()
    const warnings: { path: string; code: string }[] = []
    let failed = 0
    const warn = (file: FileRecord, error: unknown) => {
      failed++
      if (warnings.length < 100) warnings.push({ path: file.relativePath, code: errorCode(error) })
    }
    const check = () => {
      signal?.throwIfAborted()
      if (this.#closed) throw new ButlerError('SFB_CANCELLED', '插件正在卸载。')
      this.#unchanged(root, model)
    }
    for (const candidates of sizes.values()) {
      if (candidates.length < 2) continue
      for (const file of candidates) {
        check()
        try {
          const hash = await this.#guard.hash(root, file, signal, check)
          const key = `${file.size}:${hash}`
          const same = hashes.get(key) ?? []
          same.push(file)
          hashes.set(key, same)
        } catch (error) {
          check()
          warn(file, error)
        }
      }
    }
    const groups = []
    let verified = 0
    for (const [key, candidates] of hashes) {
      if (candidates.length < 2) continue
      const files = []
      for (const file of candidates) {
        if (++verified % 64 === 0) await setImmediate()
        check()
        try {
          this.#guard.verify(root, file)
          files.push(file)
        } catch (error) {
          warn(file, error)
        }
      }
      if (files.length < 2) continue
      const sha256 = key.split(':')[1]!
      const paths = files.map((file) => file.relativePath)
      const size = files[0]!.size
      groups.push({
        id: createHash('sha256').update(key).digest('hex').slice(0, 24),
        sha256, size, paths, count: paths.length,
        suggestedKeep: paths[0], redundantBytes: size * (new Set(files.map((file) => file.identity)).size - 1),
      })
    }
    check()
    return { groupCount: groups.length, groups: groups.slice(0, maxGroups), failed, warnings }
  }

  classifications(id: string, offset = 0, limit = 25, model = false, mode: 'rules' | 'content' = 'rules') {
    const { root, scan } = this.#readyScan(id, model)
    const files = this.#store.entries(id, true)
    const counts: Record<string, number> = {}
    for (const file of files) {
      const category = file.classification?.category ?? '其他'
      counts[category] = (counts[category] ?? 0) + 1
    }
    const page = files.slice(offset, offset + limit)
    if (mode === 'content') {
      for (const file of page) {
        try {
          const { title } = this.#guard.metadata(root, file)
          file.classification = contentClassification({ ...file, title })
          if (!model) file.title = title
        } catch {
          // Unsupported or stale metadata retains the offline rule result.
        }
      }
      this.#unchanged(root, model)
    }
    return { total: files.length, failed: scan.failed, counts, files: page }
  }

  aiSuggestion(scanId: string, fileId: string, signal?: AbortSignal) {
    return this.#track(this.#aiSuggestion(scanId, fileId, signal))
  }

  async #aiSuggestion(scanId: string, fileId: string, signal?: AbortSignal) {
    if (!this.config.enableAI) throw new ButlerError('SFB_AI_DISABLED', 'AI 仅在配置启用并逐次同意后可用。')
    const { root } = this.#readyScan(scanId, false)
    const file = this.#store.entries(scanId, true).find((record) => record.id === fileId)
    if (!file) throw new ButlerError('SFB_SOURCE_NOT_FOUND', '未找到对应的扫描文件。')
    const classification = file.classification
    const custom = this.#store.rules().find((rule) => matches(file, rule))
    const fallback = { category: custom?.action.category ?? classification?.category ?? '其他',
      name: file.name, source: 'rules' as const }
    const key = process.env.SFB_AI_API_KEY
    if (custom || !key) return fallback
    const metadata = this.#guard.metadata(root, file, true)
    const result = await suggestWithAI(suggestionEndpoint(this.config.aiEndpoint), this.config.aiModel, key, file, metadata, signal)
    this.#unchanged(root)
    this.#guard.verify(root, file)
    return result ?? fallback
  }

  search(id: string, query: {
    name?: string; extension?: string; category?: string; directory?: string; minSize?: number; maxSize?: number;
    modifiedAfter?: number; modifiedBefore?: number; offset?: number; limit?: number
  }, model = false) {
    this.#readyScan(id, model)
    const files = this.#store.entries(id, true).filter((file) =>
      (!query.name || file.name.toLowerCase().includes(query.name.toLowerCase())) &&
      (!query.extension || file.extension === query.extension.replace(/^\./u, '').toLowerCase()) &&
      (!query.category || file.classification?.category === query.category) &&
      (!query.directory || file.relativePath.startsWith(`${query.directory}/`)) &&
      file.size >= (query.minSize ?? 0) && file.size <= (query.maxSize ?? Infinity) &&
      file.modifiedAt >= (query.modifiedAfter ?? 0) && file.modifiedAt <= (query.modifiedBefore ?? Infinity))
    const offset = query.offset ?? 0
    return { total: files.length, files: files.slice(offset, offset + (query.limit ?? 25)) }
  }

  createPlan(scanId: string, options: PlanOptions = {}, model = false, signal?: AbortSignal) {
    return this.#track(this.#createPlan(scanId, options, model, signal))
  }

  async #createPlan(scanId: string, options: PlanOptions, model: boolean, signal?: AbortSignal) {
    const { root, scan } = this.#readyScan(scanId, model)
    const check = () => {
      signal?.throwIfAborted()
      if (this.#closed) throw new ButlerError('SFB_CANCELLED', '插件正在卸载。')
      this.#unchanged(root, model)
    }
    const result = await planFor(this.#guard, root, scan, this.#store.entries(scanId, true),
      this.#store.rules(), options, this.config.planTtlSeconds, check)
    this.#store.transaction(() => {
      this.#unchanged(root, model)
      if (!this.#store.scan(scanId)) throw new ButlerError('SFB_SCAN_NOT_FOUND', '扫描已失效。')
      this.#store.addPlan(result)
    })
    return result
  }

  plan(id: string, model = false) {
    const plan = this.#store.plan(id)
    if (!plan) throw new ButlerError('SFB_PLAN_NOT_FOUND', '未找到整理预览。')
    this.#root(plan.rootId, model)
    if (plan.expiresAt <= Date.now()) throw new ButlerError('SFB_PLAN_EXPIRED', '整理预览已过期，请重新生成。', true)
    return plan
  }

  async close() {
    if (this.#closed) return
    this.#closed = true
    const operations = this.operations.close()
    for (const job of this.#jobs.values()) job.controller.abort()
    await Promise.allSettled([...this.#jobs.values()].map((job) => job.finished).concat([...this.#active].map(async (job) => { await job })))
    await operations
    this.#store.close()
  }
}
