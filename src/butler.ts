import { createHash, randomUUID } from 'node:crypto'
import { extname, posix } from 'node:path'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'
import { suggestWithAI, suggestionEndpoint } from './ai.js'
import { classify, contentClassification, matches, validateRules } from './classification.js'
import { fingerprint, Guard, identity, parts } from './guard.js'
import { Operations } from './operations.js'
import { changed, digest, filters, makeScope, matchesFilter, rulesRevision } from './scope.js'
import type { Filters, SearchSort } from './scope.js'
import { sealPlan, summarizePlan, Targets, planFor } from './plans.js'
import { Store } from './store.js'
import { checkBackup, listBackups, stateDirectory } from './state.js'
import { ButlerError, errorCode } from './types.js'
import type { FileRecord, Log, Operation, PlanOptions, PrivacyLevel, QuarantineKeep, Root, Rule, Scan, Settings } from './types.js'

const QUARANTINE_DIR = '_待核对重复'
const isQuarantinePath = (relativePath: string) => relativePath.split('/')[0]?.normalize('NFC') === QUARANTINE_DIR
const normalizeRuleAction = (action: Rule['action']) => ({ ...action, skip: action.skip ? true : undefined })

interface ScanOptions {
  recursive?: boolean
  maxDepth?: number
  includeHidden?: boolean
  computeHash?: boolean
}

type DuplicateResult = Awaited<ReturnType<Butler['duplicates']>>
interface DuplicateJob {
  jobId: string
  owner: string
  rootId: string
  revision?: string
  scanId: string
  generation?: string
  minSize: number
  controller: AbortController
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled' | 'failed'
  progress: { verified: number; candidates: number }
  scanPartial: boolean
  result?: DuplicateResult & { totalPaths: number; totalRedundantBytes: number }
  expires?: number
}

interface Job {
  controller: AbortController
  finished: Promise<void>
}

export const privacy = (root: Root): PrivacyLevel => root.aiPrivacy ?? (root.shareMetadata ? 2 : 0)
const modelAccess = (root: Root) => root.shareMetadata && privacy(root) >= 2

export class Butler {
  readonly operations: Operations
  readonly #store: Store
  readonly #guard: Guard
  readonly #duplicatesById = new Map<string, DuplicateJob>()
  readonly #jobTimer: ReturnType<typeof setInterval>
  readonly #jobs = new Map<string, Job>()
  readonly #active = new Set<Promise<unknown>>()
  readonly #confirmations = new Map<string, { owner: string; root: string; digest: string; expires: number }>()
  readonly #aiRequests = new Map<AbortController, string>()
  readonly #backupTimer: ReturnType<typeof setInterval>
  #closed = false

  constructor(readonly config: Settings, readonly log: Log = () => {}) {
    const path = stateDirectory(config.stateDir)
    this.#guard = new Guard(path)
    this.#store = new Store(path, this.#guard)
    try {
      this.operations = new Operations(this.#store, this.#guard, config.planTtlSeconds, config.historyRetentionDays, log)
    } catch (error) {
      this.#store.close()
      throw error
    }
    const backup = () => {
      try { this.#store.backup(true) } catch (error) { this.log('warn', 'backup-failed', { code: errorCode(error) }) }
    }
    backup()
    this.#backupTimer = setInterval(backup, 3_600_000)
    this.#backupTimer.unref()
    this.#jobTimer = setInterval(() => this.#pruneDuplicates(), 30_000).unref()
  }

  expireOwner(id: string) {
    for (const [key, grant] of this.#confirmations) if (grant.owner === id) this.#confirmations.delete(key)
    this.#invalidateDuplicates((job) => job.owner === id)
    this.operations.expireOwner(id)
    if (!this.#closed) {
      try { this.#store.expireOwner(id) }
      catch (error) { this.log('warn', 'session-expire', { code: errorCode(error) }) }
    }
  }

  capacity(rootId: string) {
    this.#root(rootId)
    return this.#store.capacity(rootId)
  }

  cleanIndex(rootId: string, id: string, generation: string | null) {
    const result = this.#store.cleanIndex(rootId, id, generation)
    this.#invalidateDuplicates((job) => job.scanId === id)
    return result
  }

  database() {
    return { restored: this.#store.restored, backups: listBackups(this.#store.path) }
  }

  verifyBackup(name: string) {
    return checkBackup(this.#store.path, name)
  }

  backup() {
    this.#store.backup()
    return this.database()
  }

  pendingCount() {
    return this.#store.pendingCount()
  }

  recovery(offset: number, limit: number, processed = false) {
    return this.#store.recoveryBatches(offset, limit, processed)
  }

  rootCapability(rootId: string) {
    const root = this.#root(rootId, false, true)
    return root.needsReauthorization
      ? { platform: process.platform, arch: process.arch, readable: false, canPreview: false, canExecute: false, code: 'SFB_ROOT_NOT_AUTHORIZED' }
      : this.#guard.capability(root)
  }

  reauthorizeRestoredRoot(rootId: string) {
    const root = this.#root(rootId, false, true)
    if (!root.needsReauthorization) return root
    if (this.#guard.authorize(root.path).identity !== root.identity) {
      throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '原目录已被替换，请撤销旧授权并重新添加目录。')
    }
    const restored = { ...root, needsReauthorization: false, revision: randomUUID() }
    this.#store.reauthorizeRoot(restored)
    return restored
  }

  roots(model = false) {
    return this.#store.roots().filter((root) => !model || modelAccess(root)).map((root) => model
      ? { id: root.id, maxDepth: root.maxDepth }
      : root)
  }

  authorize(path: string, maxDepth = this.config.maxDepth, exclude: string[] = [], shareMetadata = false, allowWrite = false, aiPrivacy?: PrivacyLevel) {
    this.#validateRootSettings(maxDepth, exclude, aiPrivacy)
    if (aiPrivacy !== undefined && aiPrivacy < 2) shareMetadata = false
    const bound = this.#guard.authorize(path)
    if (this.#store.roots().some((root) => root.path === bound.path)) {
      throw new ButlerError('SFB_ROOT_EXISTS', '目录已授权。可在目录设置中调整。')
    }
    const root: Root = { ...bound, id: randomUUID(), maxDepth, exclude, shareMetadata, allowWrite, aiPrivacy, revision: randomUUID() }
    this.#store.addRoot(root)
    return root
  }

  impact(id: string) {
    this.#root(id)
    const duplicates = [...this.#duplicatesById.values()].filter((job) => job.rootId === id && !job.expires).length
    return { ...this.#store.impact(id), duplicates, ai: [...this.#aiRequests.values()].filter((rootId) => rootId === id).length }
  }

  updateRoot(id: string, options: Partial<Pick<Root, 'maxDepth' | 'exclude' | 'shareMetadata' | 'allowWrite' | 'aiPrivacy'>> & { expectedRevision?: string }) {
    const result = this.#store.updateRoot(id, options.expectedRevision, (current) => {
      const root = { ...current }
      if (options.maxDepth !== undefined) root.maxDepth = options.maxDepth
      if (options.exclude !== undefined) root.exclude = options.exclude
      if (options.allowWrite !== undefined && Boolean(current.allowWrite) !== options.allowWrite) root.allowWrite = options.allowWrite
      if (options.aiPrivacy !== undefined && privacy(current) !== options.aiPrivacy) root.aiPrivacy = options.aiPrivacy
      if (options.shareMetadata !== undefined && options.shareMetadata !== current.shareMetadata) {
        root.aiPrivacy ??= privacy(current)
        root.shareMetadata = options.shareMetadata
      }
      if (privacy(root) < 2) root.shareMetadata = false
      this.#validateRootSettings(root.maxDepth, root.exclude, root.aiPrivacy)
      return root
    })
    if (result.changed) this.#abortAI(id)
    return result.root
  }

  #validateRootSettings(maxDepth: number, exclude: string[], aiPrivacy?: PrivacyLevel) {
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > this.config.maxDepth ||
      (aiPrivacy !== undefined && ![0, 1, 2, 3].includes(aiPrivacy)) ||
      exclude.length > 100 || exclude.some((pattern) => !pattern || pattern.startsWith('/') || pattern.length > 255 || pattern.includes('\0'))) {
      throw new ButlerError('SFB_INVALID_CONFIG', '请检查目录深度和排除规则。')
    }
  }

  revoke(rootId: string) {
    const revoked = this.#store.revoke(rootId)
    this.#abortAI(rootId)
    return revoked
  }

  #abortAI(rootId?: string) {
    this.#invalidateDuplicates((job) => !rootId || job.rootId === rootId)
    for (const [key, grant] of this.#confirmations) if (!rootId || grant.root === rootId) this.#confirmations.delete(key)
    for (const [controller, id] of this.#aiRequests) {
      if (!rootId || rootId === id) controller.abort(new ButlerError('SFB_AI_PRIVACY', '模型数据授权已变化，已停止请求。'))
    }
  }

  setRules(input: unknown, expected?: string) {
    const rules = validateRules(input)
    this.#store.setRules(rules, expected)
    return rules
  }

  ruleSettings() {
    const rules = this.rules()
    return { rules, rulesRevision: rulesRevision(rules) }
  }

  rules() {
    return this.#store.rules()
  }

  overview(rootId: string) {
    this.#root(rootId, false, true)
    const scans = this.#store.scans(rootId)
    return {
      scans,
      plans: this.#store.plans(rootId).map((plan) => ({
        ...plan,
        batchId: this.#store.planForBatch(plan.id)?.id,
      })),
      history: this.#store.history(0, 5, rootId),
    }
  }

  history(offset = 0, limit = 25, rootId?: string, model = false, kind?: 'organize' | 'undo') {
    return this.#store.history(offset, limit, rootId, model, kind)
  }

  previewRule(rootId: string, input: unknown) {
    this.#root(rootId)
    const candidate = validateRules([input])[0]!
    const scan = this.#store.latestReadyScan(rootId)
    if (!scan) {
      return {
        hasScan: false, scanId: null, scanStartedAt: null as number | null, scanPartial: false,
        totalFiles: 0, matchedCount: 0, samples: [] as string[], conflicts: [] as Array<{ ruleName: string; count: number }>,
      }
    }
    const candidateDigest = digest(normalizeRuleAction(candidate.action))
    const activeOthers = this.rules().filter((rule) => rule.id !== candidate.id && rule.enabled !== false)
    const higher = activeOthers.filter((rule) => rule.priority > candidate.priority)
    const samePriorityDiff = activeOthers.filter((rule) =>
      rule.priority === candidate.priority && digest(normalizeRuleAction(rule.action)) !== candidateDigest)
    const files = this.#store.entries(scan.id, true)
    let matchedCount = 0
    const samples: string[] = []
    const conflicts = new Map<string, { ruleName: string; count: number }>()
    if (candidate.enabled !== false) {
      for (const file of files) {
        if (!matches(file, candidate)) continue
        matchedCount++
        if (samples.length < 10) samples.push(file.relativePath)
        if (higher.some((rule) => matches(file, rule))) continue
        for (const other of samePriorityDiff) {
          if (!matches(file, other)) continue
          const prev = conflicts.get(other.id) ?? { ruleName: other.name, count: 0 }
          prev.count++
          conflicts.set(other.id, prev)
        }
      }
    }
    return {
      hasScan: true, scanId: scan.id, scanStartedAt: scan.startedAt, scanPartial: scan.status === 'partial',
      totalFiles: scan.files, matchedCount, samples, conflicts: [...conflicts.values()],
    }
  }

  batch(id: string, offset = 0, limit = 25, model = false) {
    const batch = this.operations.batch(id)
    if (model) this.#root(batch.rootId, true)
    if (!model) return { ...batch, entries: this.#store.journal(id, offset, limit).map((entry) =>
      ({ ...entry, resolution: this.#store.resolution(entry.operation.id) })) }
    const hide = this.privatePaths(batch.rootId)
    const visible = this.#store.journal(id).filter(({ operation: op }) =>
      !hide(op.source, op.fingerprint.split(':', 2).join(':')) && !(batch.kind === 'undo' && op.contentDerived))
    return { ...batch, entries: visible.slice(offset, offset + limit) }
  }

  reportEntries(id: string) {
    return this.#store.journalPages(id)
  }

  undoPreview(batchId: string, model = false) {
    const batch = this.operations.batch(batchId)
    if (model) this.#root(batch.rootId, true)
    return this.operations.undoPreview(batchId)
  }

  #root(id: string, model = false, permitRestored = false) {
    const root = this.#store.root(id)
    if (!root || (!permitRestored && root.needsReauthorization) || (model && !modelAccess(root))) {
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
    const { scan, root } = this.#scan(id, model)
    if (model) {
      const visible = this.#visibleFiles(id, root, true, false)
      const files = visible.filter((entry) => entry.kind === 'file').length
      // A failed read has no entry. Recheck retained paths directly and use
      // overflow counts only while the privacy snapshot is still current.
      const hidden = this.#store.privateNames(root.path)
      const warnings = scan.warnings.filter(({ path }) => !path || !hidden(path))
      const { warningOverflow, ...summary } = scan
      const extra = warningOverflow?.visibility === this.#store.visibility(true) ? warningOverflow.visible : 0
      return { ...summary, files, directories: visible.length - files, skipped: 0, failed: warnings.length + extra, warnings,
        entries: visible.slice(offset, offset + limit) }
    }
    return { ...scan, counts: scan.generation ? this.#store.counts(id) : undefined, entries: limit > 0 ? this.#store.page(id, offset, limit) : [] }
  }

  privatePaths(rootId: string) {
    return this.#store.privateNames(this.#root(rootId, true).path)
  }

  #visibleFiles(id: string, root: Root, model: boolean, filesOnly = true) {
    const files = this.#store.entries(id, filesOnly)
    if (!model) return files
    const hidden = this.#store.privateNames(root.path)
    return files.filter((file) => !hidden(file.relativePath, file.identity))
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
    const hidden = this.#store.privateNames(root.path)
    const warn = (path: string, code: string) => {
      scan.failed++
      if (scan.warnings.length < 100) scan.warnings.push({ path, code })
      else {
        scan.warningOverflow ??= { visibility: this.#store.visibility(true), visible: 0 }
        if (!path || !hidden(path)) scan.warningOverflow.visible++
      }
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

  #invalidateDuplicates(invalid: (job: DuplicateJob) => boolean) {
    for (const [id, job] of this.#duplicatesById) {
      if (!invalid(job)) continue
      job.controller.abort()
      delete job.result
      this.#duplicatesById.delete(id)
    }
  }

  #validJob(job: DuplicateJob) {
    const root = this.#store.root(job.rootId)
    const scan = this.#store.scan(job.scanId)
    return !this.#closed && !!root && !root.needsReauthorization && root.revision === job.revision &&
      !!scan?.generation && scan.generation === job.generation && (!job.expires || job.expires > Date.now())
  }

  #pruneDuplicates() {
    let results = 0, paths = 0, ended = 0
    for (const job of [...this.#duplicatesById.values()].reverse()) {
      if (!job.expires) continue
      if (job.expires <= Date.now()) {
        this.#duplicatesById.delete(job.jobId)
        continue
      }
      if (job.result) {
        results++
        paths += job.result.groups.reduce((sum, group) => sum + group.count, 0)
      }
      if (results > 5 || paths > 100_000 || ++ended > 64) {
        this.#duplicatesById.delete(job.jobId)
        delete job.result
      }
    }
  }

  #duplicateJob(owner: string, jobId: string) {
    const job = this.#duplicatesById.get(jobId)
    if (!job || job.owner !== owner || !this.#validJob(job)) {
      if (job?.owner === owner) this.#invalidateDuplicates((item) => item === job)
      throw new ButlerError('SFB_DUPLICATES_EXPIRED', '结果已过期，请重新检测。')
    }
    this.#duplicatesById.delete(jobId)
    this.#duplicatesById.set(jobId, job)
    return job
  }

  startDuplicates(owner: string, scanId: string, minSize = 0) {
    const { root, scan } = this.#readyScan(scanId, false)
    if (!scan.generation || !owner || !Number.isSafeInteger(minSize) || minSize < 0) throw changed()
    for (const job of this.#duplicatesById.values()) {
      if (job.owner === owner && job.scanId === scanId && job.minSize === minSize && !job.expires && this.#validJob(job)) {
        return this.duplicateStatus(owner, job.jobId)
      }
    }
    const job: DuplicateJob = { jobId: randomUUID(), owner, rootId: root.id, revision: root.revision, scanId,
      generation: scan.generation, scanPartial: scan.status === 'partial', minSize,
      status: 'queued', controller: new AbortController(), progress: { verified: 0, candidates: 0 } }
    if ([...this.#duplicatesById.values()].filter((job) => !job.expires).length >= 10) throw new ButlerError('SFB_BUSY', '已有查重任务排队。', true)
    this.#duplicatesById.set(job.jobId, job)
    this.#track(this.#runDuplicates(job))
    return this.duplicateStatus(owner, job.jobId)
  }

  async #runDuplicates(job: DuplicateJob) {
    const signal = job.controller.signal
    try {
      do {
        await setImmediate(undefined, { signal })
        if (!this.#validJob(job)) throw changed()
        if ([...this.#duplicatesById.values()].filter((item) => item.status === 'running').length < 2) break
        await sleep(50, undefined, { signal })
      } while (true)
      job.status = 'running'
      const result = await this.#duplicates(job.scanId, job.minSize, 100_000, false, signal, job.progress)
      signal.throwIfAborted()
      if (!this.#validJob(job)) throw changed()
      let totalPaths = 0, totalRedundantBytes = 0
      for (const group of result.groups) {
        totalPaths += group.count
        totalRedundantBytes += group.redundantBytes
      }
      job.result = { ...result, totalPaths, totalRedundantBytes }
      job.status = result.failed ? 'partial' : 'completed'
    } catch {
      job.status = signal.aborted ? 'cancelled' : 'failed'
    } finally {
      job.expires ??= Date.now() + 1_800_000
      if (this.#duplicatesById.has(job.jobId)) {
        this.#duplicatesById.delete(job.jobId)
        this.#duplicatesById.set(job.jobId, job)
        this.#pruneDuplicates()
      }
    }
  }

  duplicateStatus(owner: string, id: string, cancel = false) {
    const job = this.#duplicateJob(owner, id)
    if (cancel && !job.expires) {
      job.status = 'cancelled'
      job.expires = Date.now() + 1_800_000
      job.controller.abort()
    }
    return { jobId: id, status: job.status, scanId: job.scanId, ...job.progress,
      groupCount: job.result?.groupCount, failed: job.result?.failed }
  }

  duplicatePage(owner: string, id: string, offset: number, limit: number, groupId?: string, pathOffset = 0) {
    const { result, scanPartial } = this.#duplicateJob(owner, id)
    if (!result) throw new ButlerError('SFB_SCAN_NOT_READY', '查重尚未完成或已取消。')
    const groups = groupId ? result.groups.filter((group) => group.id === groupId) : result.groups.slice(offset, offset + limit)
    return { groupCount: result.groupCount, failed: result.failed, scanPartial,
      totalPaths: result.totalPaths, totalRedundantBytes: result.totalRedundantBytes,
      groups: groups.map(({ paths, ...group }) =>
      ({ ...group, paths: paths.slice(pathOffset, pathOffset + 25) })) }
  }

  duplicateExport(owner: string, id: string) {
    const job = this.#duplicateJob(owner, id)
    if (!job.result) throw new ButlerError('SFB_SCAN_NOT_READY', '查重尚未完成或已取消。')
    return {
      jobId: job.jobId, scanId: job.scanId, rootId: job.rootId, status: job.status,
      scanPartial: job.scanPartial, minSize: job.minSize,
      groupCount: job.result.groupCount, totalPaths: job.result.totalPaths,
      totalRedundantBytes: job.result.totalRedundantBytes,
      failed: job.result.failed, warnings: job.result.warnings, groups: job.result.groups,
    }
  }

  async duplicateQuarantinePlan(owner: string, id: string, groupId?: string) {
    if (groupId !== undefined && !/^[0-9a-f]{24}$/u.test(groupId)) {
      throw new ButlerError('SFB_INVALID_ARGUMENT', '无效的重复分组标识。')
    }
    const job = this.#duplicateJob(owner, id)
    if (!job.result) throw new ButlerError('SFB_SCAN_NOT_READY', '查重尚未完成或已取消。')
    if (!this.#validJob(job)) throw changed()
    const { root, scan } = this.#readyScan(job.scanId, false)
    const selectedGroups = groupId !== undefined ? job.result.groups.filter((group) => group.id === groupId) : job.result.groups
    if (!selectedGroups.length) throw new ButlerError('SFB_PLAN_EMPTY', '未找到可隔离的重复文件组。')
    const allFiles = this.#store.entries(job.scanId, true)
    const byPath = new Map(allFiles.map((file) => [file.relativePath, file]))
    const targets = new Targets(this.#guard, root)
    const operations: Operation[] = []
    const quarantineKeeps: QuarantineKeep[] = []
    const added = new Set<string>()
    for (const group of selectedGroups) {
      const records = group.paths
        .filter((path) => !isQuarantinePath(path))
        .map((path) => byPath.get(path))
        .filter((file): file is FileRecord => Boolean(file))
      if (records.length < 2) continue
      const identityCounts = new Map<string, number>()
      for (const file of records) identityCounts.set(file.identity, (identityCounts.get(file.identity) ?? 0) + 1)
      const keepRecord = (group.suggestedKeep && !isQuarantinePath(group.suggestedKeep) ? byPath.get(group.suggestedKeep) : undefined) ?? records[0]!
      let keepValid = true
      try {
        this.#guard.verify(root, keepRecord)
      } catch {
        keepValid = false
      }
      quarantineKeeps.push({
        groupId: group.id, fileId: keepRecord.id, source: keepRecord.relativePath,
        identity: keepRecord.identity, fingerprint: keepRecord.fingerprint,
        memberIds: records.map((file) => file.id),
      })
      for (const file of records) {
        if (file.relativePath === keepRecord.relativePath || added.has(file.id)) continue
        added.add(file.id)
        const baseOp: Operation = {
          id: randomUUID(), fileId: file.id, source: file.relativePath, target: null,
          type: 'SKIP', reason: '重复文件副本（隔离至 _待核对重复）',
          confidence: 1, fingerprint: file.fingerprint, size: file.size, selected: false,
          quarantineGroupId: group.id,
        }
        if (!keepValid) {
          operations.push({ ...baseOp, conflict: 'SFB_FILE_CHANGED', reason: '建议保留的原文件已变化或缺失，已跳过本组隔离，请重新查重。' })
          continue
        }
        if (file.identity === keepRecord.identity || (identityCounts.get(file.identity) ?? 0) > 1) {
          operations.push({ ...baseOp, conflict: 'SFB_HARDLINK_READ_ONLY', reason: '硬链接不占额外空间，已跳过隔离。' })
          continue
        }
        const target = posix.join(QUARANTINE_DIR, file.relativePath)
        try {
          this.#guard.verify(root, file)
          parts(target, true)
          if (this.#guard.excluded(root, target, true)) {
            throw new ButlerError('SFB_PATH_ESCAPE', '隔离目录位于排除范围。')
          }
          const existing = targets.check(target)
          if (existing) {
            operations.push({ ...baseOp, target, conflict: existing,
              reason: existing === 'SFB_PARENT_CHANGED' ? '父目录的实际拼写不同，请核对。' : '目标名称已被占用。' })
            continue
          }
          if (targets.plannedConflict(target)) {
            operations.push({ ...baseOp, target, conflict: 'SFB_TARGET_EXISTS', reason: '目标与同一计划中的其他文件或目录冲突。' })
            continue
          }
          const parents = this.#guard.preflight(root, file.relativePath, target)
          targets.reserve(target)
          operations.push({ ...baseOp, target, parents, selected: true, type: 'MOVE', reason: '重复文件副本（建议隔离至 _待核对重复）' })
        } catch (error) {
          const code = errorCode(error)
          operations.push({ ...baseOp, target, conflict: code,
            reason: error instanceof ButlerError ? error.message : '无法校验文件或隔离目录。' })
        }
      }
    }
    if (!operations.length || !quarantineKeeps.length) throw new ButlerError('SFB_PLAN_EMPTY', '没有可隔离的重复文件副本。')
    const createdAt = Date.now()
    const visibility = this.#store.visibility(false)
    const summary = summarizePlan(operations)
    const plan = sealPlan({
      id: randomUUID(), rootId: root.id, scanId: scan.id, ruleVersion: rulesRevision(this.#store.rules()),
      rootRevision: root.revision, duplicateQuarantine: true, quarantineKeeps,
      scope: makeScope(root, scan, false, visibility, {}, allFiles.length),
      createdAt, expiresAt: createdAt + this.config.planTtlSeconds * 1000,
      operationCount: summary.selectedCount, totalBytes: summary.totalBytes,
      warnings: scan.status === 'partial' ? ['扫描结果不完整，本预览仅包含已成功读取的文件。'] : [],
      operations,
    })
    this.#store.transaction(() => {
      this.#unchanged(root, false)
      this.#store.checkPlan(plan)
      this.#store.addPlan(plan)
    })
    return plan
  }

  duplicates(id: string, minSize = 0, maxGroups = 25, model = false, signal?: AbortSignal) {
    return this.#track(this.#duplicates(id, minSize, maxGroups, model, signal))
  }

  async #duplicates(id: string, minSize: number, maxGroups: number, model: boolean, signal?: AbortSignal,
    progress = { verified: 0, candidates: 0 }) {
    const release = this.#store.holdScan(id)
    try { return await this.#hashGroups(id, minSize, maxGroups, model, signal, progress) }
    finally { release() }
  }

  async #hashGroups(id: string, minSize: number, maxGroups: number, model: boolean, signal: AbortSignal | undefined,
    progress: { verified: number; candidates: number }) {
    const { root, scan } = this.#readyScan(id, model)
    const visibility = this.#store.visibility(model)
    const sizes = new Map<number, FileRecord[]>()
    let collected = 0
    for (const file of this.#visibleFiles(id, root, model)) {
      if (++collected % 256 === 0) {
        await setImmediate()
        signal?.throwIfAborted()
        this.#unchanged(root, model)
      }
      if (file.size < minSize || isQuarantinePath(file.relativePath)) continue
      const group = sizes.get(file.size) ?? []
      group.push(file)
      sizes.set(file.size, group)
    }
    for (const files of sizes.values()) if (files.length > 1) progress.candidates += files.length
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
    const recheck = () => {
      check()
      if (this.#store.scan(id)?.generation !== scan.generation || visibility !== this.#store.visibility(model)) throw changed()
    }
    for (const candidates of sizes.values()) {
      if (candidates.length < 2) continue
      for (const file of candidates) {
        if (progress.verified % 32 === 0) recheck()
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
        progress.verified++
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
    recheck()
    groups.sort((a, b) => b.redundantBytes - a.redundantBytes || (a.id < b.id ? -1 : 1))
    return { groupCount: groups.length, groups: groups.slice(0, maxGroups), failed, warnings }
  }

  classifications(id: string, offset = 0, limit = 25, model = false, mode: 'rules' | 'content' = 'rules') {
    const { root, scan, total, counts, page } = this.#store.transaction(() => {
      const { root, scan } = this.#readyScan(id, model)
      if (!model) {
        const result = this.#store.query(id, {}, offset, limit)
        return { root, scan, total: result.total, counts: this.#store.counts(id), page: result.files }
      }
      const files = this.#visibleFiles(id, root, true)
      const counts: Record<string, number> = {}
      for (const file of files) {
        const category = file.classification?.category ?? '其他'
        counts[category] = (counts[category] ?? 0) + 1
      }
      return { root, scan, total: files.length, counts, page: files.slice(offset, offset + limit) }
    }, true)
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
    return { total, failed: model ? undefined : scan.failed, counts, files: page }
  }

  #candidate(scanId: string, fileId: string, level: PrivacyLevel) {
    if (!this.config.enableAI) throw new ButlerError('SFB_AI_DISABLED', 'AI 未启用，可使用离线规则。')
    const { root, scan } = this.#readyScan(scanId, false)
    if (![1, 2, 3].includes(level) || level > privacy(root)) {
      throw new ButlerError('SFB_AI_PRIVACY', '请先为此目录授权该数据级别，并在发送前确认。')
    }
    const file = this.#store.file(scanId, fileId)
    if (!file) throw new ButlerError('SFB_SOURCE_NOT_FOUND', '未找到对应的扫描文件。')
    const rules = this.rules()
    const custom = rules.find((rule) => matches(file, rule))
    const local = { category: custom?.action.category ?? file.classification?.category ?? '其他',
      name: file.name, source: 'rules' as const }
    const version = this.#store.visibility(true)
    this.#guard.verify(root, file)
    const endpoint = suggestionEndpoint(this.config.aiEndpoint)
    const model = this.config.aiModel
    const key = process.env.SFB_AI_API_KEY
    if (!custom && !key) throw new ButlerError('SFB_AI_UNAVAILABLE', '尚未配置服务密钥，请使用离线预览。')
    const hidden = this.#store.privateNames(root.path)(file.relativePath, file.identity)
    const data: { title?: string; excerpt?: string; name?: string; relativePath?: string } = {}
    if (!custom && level === 3) {
      const meta = this.#guard.metadata(root, file, true)
      if (meta.title) data.title = meta.title
      if (meta.excerpt) data.excerpt = meta.excerpt
    } else if (!custom && level === 2 && !hidden) {
      data.name = file.name
      data.relativePath = file.relativePath
    }
    this.#guard.verify(root, file)
    const fields = { extension: file.extension, size: file.size, modifiedAt: file.modifiedAt, ...data }
    const omitted = ['name', 'relativePath', 'title', 'excerpt'].filter((name) => !(name in data))
    const ruleVersion = rulesRevision(rules)
    const binding = digest([scan.id, scan.generation, file.id, file.fingerprint, root.id, root.revision, endpoint.href,
      model, digest(key ?? ''), level, fields, version, ruleVersion])
    const check = () => {
      this.#unchanged(root)
      if (this.#closed || this.#store.scan(scanId)?.generation !== scan.generation ||
          !this.config.enableAI || process.env.SFB_AI_API_KEY !== key || this.config.aiModel !== model ||
          suggestionEndpoint(this.config.aiEndpoint).href !== endpoint.href ||
          this.#store.visibility(true) !== version || rulesRevision(this.rules()) !== ruleVersion) throw this.#staleAI()
      this.#guard.verify(root, file)
    }
    return { binding, root, file, model, endpoint, data, fields, omitted, hidden, key, check, local, custom }
  }

  #staleAI() {
    return new ButlerError('SFB_AI_PREVIEW_STALE', '发送许可已失效或字段已改变，请重新核对。')
  }

  cancelAI(owner: string, token: string) {
    if (this.#confirmations.get(token)?.owner === owner) this.#confirmations.delete(token)
    return { cancelled: true }
  }

  aiPreview(owner: string, scanId: string, fileId: string, level: PrivacyLevel) {
    if (!owner || this.#closed) throw this.#staleAI()
    const candidate = this.#candidate(scanId, fileId, level)
    candidate.check()
    if (candidate.custom) return { local: candidate.local }
    const token = randomUUID()
    const expires = Date.now() + 60_000
    for (const [id, item] of this.#confirmations) if (item.expires <= Date.now()) this.#confirmations.delete(id)
    while (this.#confirmations.size >= 256) this.#confirmations.delete(this.#confirmations.keys().next().value!)
    this.#confirmations.set(token, { owner, root: candidate.root.id, digest: candidate.binding, expires })
    return { token, expires, host: candidate.endpoint.host, model: candidate.model, level,
      fields: candidate.fields, omitted: candidate.omitted, protected: candidate.hidden }
  }

  aiSuggestion(scanId: string, fileId: string, level: PrivacyLevel = 0, signal?: AbortSignal, owner = '', token = '') {
    return this.#track(this.#aiSuggestion(scanId, fileId, level, signal, owner, token))
  }

  async #aiSuggestion(scanId: string, fileId: string, level: PrivacyLevel, signal: AbortSignal | undefined, owner: string, token: string) {
    const grant = this.#confirmations.get(token)
    if (!grant || !owner || grant.owner !== owner || grant.expires <= Date.now()) {
      const { root } = this.#readyScan(scanId, false)
      if (!level || level > privacy(root)) throw new ButlerError('SFB_AI_PRIVACY', '目录没有授权此级别。')
      throw this.#staleAI()
    }
    let candidate
    try {
      candidate = this.#candidate(scanId, fileId, level)
    } catch (error) {
      this.#confirmations.delete(token)
      if (errorCode(error) === 'SFB_AI_PRIVACY' || errorCode(error) === 'SFB_ROOT_NOT_AUTHORIZED') throw error
      throw this.#staleAI()
    }
    const { root, file, binding, check, data, key, endpoint, model, fields } = candidate
    const controller = new AbortController()
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    this.#aiRequests.set(controller, root.id)
    const audit = { channel: 'web', level, fields: Object.keys(fields) }
    let sent = false
    try {
      const request = this.#store.transaction(() => {
        requestSignal.throwIfAborted()
        check()
        if (!key || grant !== this.#confirmations.get(token) || grant.digest !== binding || grant.expires <= Date.now()) throw this.#staleAI()
        this.#confirmations.delete(token)
        sent = true
        const pending = suggestWithAI(endpoint, model, key, file, data, requestSignal)
        void pending.catch(() => {})
        return { pending }
      })
      const result = await request.pending
      requestSignal.throwIfAborted()
      check()
      if (!result) throw new ButlerError('SFB_AI_UNAVAILABLE', '请求可能已发送，未收到可用建议。可继续离线预览。')
      this.log('info', 'suggestion', { ...audit, result: 'ok' })
      return result
    } catch (error) {
      this.log('warn', 'suggestion', { ...audit, result: sent ? 'unknown' : 'blocked', code: errorCode(error) })
      if (sent && !(error instanceof ButlerError)) throw new ButlerError('SFB_AI_UNAVAILABLE', '请求可能已发送，已停止等待。')
      throw error
    } finally {
      this.#confirmations.delete(token)
      this.#aiRequests.delete(controller)
    }
  }

  searchFacets(id: string) {
    return this.#store.transaction(() => {
      this.#readyScan(id, false)
      return {
        topExtensions: this.#store.topExtensions(id, 8),
        directories: this.#store.directories(id, 200),
      }
    }, true)
  }

  search(id: string, query: Filters & { offset?: number; limit?: number; sort?: SearchSort }, model = false) {
    return this.#store.transaction(() => {
      const { root, scan } = this.#readyScan(id, model)
      const filter = filters(query)
      const version = this.#store.visibility(model)
      const offset = query.offset ?? 0, limit = query.limit ?? 25
      if (!model) {
        const result = this.#store.query(id, filter, offset, limit, query.sort ?? 'path_asc')
        return { ...result, scope: makeScope(root, scan, false, version, filter, result.total) }
      }
      const files = this.#visibleFiles(id, root, true).filter((file) => matchesFilter(file, filter))
      return { total: files.length, files: files.slice(offset, offset + limit),
        scope: makeScope(root, scan, true, version, filter, files.length) }
    }, true)
  }

  createPlan(scanId: string, options: PlanOptions = {}, model = false, signal?: AbortSignal) {
    return this.#track(this.#createPlan(scanId, options, model, signal))
  }

  async #createPlan(scanId: string, options: PlanOptions, model: boolean, signal?: AbortSignal) {
    if (options.scope && !this.#store.scan(scanId)) throw changed()
    const { root, scan } = this.#readyScan(scanId, model)
    if (options.scope && !options.scope.filters) throw changed()
    const check = () => {
      signal?.throwIfAborted()
      if (this.#closed) throw new ButlerError('SFB_CANCELLED', '插件正在卸载。')
      this.#unchanged(root, model)
    }
    const base = options.scope?.filters ?? { ...options.filters, extension: options.extension ?? options.filters?.extension,
      category: options.category ?? options.filters?.category }
    const search = this.search(scanId, { ...base, limit: 100_000 }, model)
    if (options.scope && (search.scope.scopeDigest !== options.scope.scopeDigest || options.scope.count !== search.total ||
        options.scope.kind !== search.scope.kind || options.scope.channel !== search.scope.channel)) throw changed()
    const extra = filters({ ...options.filters, extension: options.extension ?? options.filters?.extension, category: options.category ?? options.filters?.category })
    const files = search.files.filter((file) => matchesFilter(file, extra))
    if (!files.length) throw new ButlerError('SFB_PLAN_EMPTY', '没有匹配的文件，请调整筛选。')
    const result = await planFor(this.#guard, root, scan, files, this.#store.rules(),
      { ...options, scope: search.scope }, this.config.planTtlSeconds, check)
    this.#store.transaction(() => {
      this.#unchanged(root, model)
      this.#store.checkPlan(result)
      this.#store.addPlan(result)
    })
    return result
  }

  planDetail(id: string) {
    const plan = this.plan(id)
    return { ...plan, batchId: this.#store.planForBatch(id)?.id }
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
    this.#abortAI()
    clearInterval(this.#backupTimer)
    clearInterval(this.#jobTimer)
    const operations = this.operations.close()
    for (const job of this.#jobs.values()) job.controller.abort()
    await Promise.allSettled([...this.#jobs.values()].map((job) => job.finished).concat([...this.#active].map(async (job) => { await job })))
    await operations
    this.#store.close()
  }
}
