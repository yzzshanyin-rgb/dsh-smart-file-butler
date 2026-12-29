import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { sameAfterMove } from './guard.js'
import type { Guard } from './guard.js'
import { editPlan, sealPlan, summarizePlan, Targets } from './plans.js'
import type { PlanEdit } from './plans.js'
import { overlaps, pathKey } from './store.js'
import type { Store } from './store.js'
import { ButlerError, errorCode } from './types.js'
import type { Batch, JournalEntry, Log, Operation, Plan, Root } from './types.js'

const digestToken = (token: string) => createHash('sha256').update(token).digest('hex')

export class Operations {
  readonly #lockPath: string
  #active?: { batchId: string; finished: Promise<void> }
  #closed = false
  readonly #observations = new Map<string, { owner: string; id: string; hash: string; expires: number }>()

  constructor(
    readonly store: Store, readonly guard: Guard,
    readonly ttlSeconds: number, readonly retentionDays: number, readonly log: Log,
  ) {
    this.#lockPath = join(store.path, 'operation.lock')
    const lock = this.guard.lock(this.#lockPath)
    if (lock !== undefined) {
      try {
        this.#recoverInterrupted()
        this.cleanup()
      } finally {
        closeSync(lock)
      }
    }
  }

  writable(rootId: string) {
    const root = this.store.root(rootId)
    if (!root || root.needsReauthorization) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录未授权。')
    if (!root.allowWrite) throw new ButlerError('SFB_READ_ONLY_ROOT', '请在目录设置中启用整理写入。')
    return root
  }

  #writableCapability(root: Root) {
    const capacity = this.guard.capability(root)
    if (!capacity.canExecute) {
      throw new ButlerError(capacity.code ?? 'SFB_PERMISSION_DENIED', '当前目录无法安全执行。请在目录设置中查看检测结果。', true)
    }
  }

  #plan(id: string, expected: string) {
    const plan = this.store.plan(id)
    if (!plan) throw new ButlerError('SFB_PLAN_NOT_FOUND', '计划不存在或授权已撤销。')
    if (plan.retryBatchId && plan.expiresAt <= Date.now()) throw this.store.staleRecovery()
    if (plan.expiresAt <= Date.now()) throw new ButlerError('SFB_PLAN_EXPIRED', '计划已过期，请重新生成。')
    if (plan.digest !== expected) throw new ButlerError('SFB_PLAN_MISMATCH', '预览已变化，请重新查看后确认。')
    return plan
  }

  edit(planId: string, digest: string, edits: PlanEdit[]) {
    const plan = this.#plan(planId, digest)
    const root = this.store.root(plan.rootId)
    if (!root) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录未授权。')
    if (plan.undoBatchId && edits.some((edit) => edit.target !== undefined)) {
      throw new ButlerError('SFB_UNDO_CONFLICT', '恢复目标固定为文件原路径。')
    }
    if (plan.duplicateQuarantine && edits.some((edit) => edit.target !== undefined)) {
      throw new ButlerError('SFB_INVALID_ARGUMENT', '重复文件隔离目标固定在 _待核对重复/ 目录内，仅可调整勾选。')
    }
    const updated = editPlan(this.guard, root, plan, edits)
    this.store.replacePlan(updated, digest)
    return updated
  }

  discard(planId: string, digest: string) {
    return this.store.discardPlan(planId, digest)
  }

  selectAll(planId: string, digest: string, selected: boolean) {
    const plan = this.#plan(planId, digest)
    const edits = plan.operations.filter((operation) => operation.type !== 'SKIP')
      .map((operation) => ({ id: operation.id, selected }))
    return this.edit(planId, digest, edits)
  }

  approve(planId: string, expectedDigest: string, ownerId: string) {
    if (!ownerId) throw new ButlerError('SFB_APPROVAL_REQUIRED', '需要可信用户确认。')
    const checkedRoot = this.writable(this.#plan(planId, expectedDigest).rootId)
    this.#writableCapability(checkedRoot)
    return this.store.transaction(() => {
      const plan = this.#plan(planId, expectedDigest)
      this.#checkRoot(plan.rootId, checkedRoot)
      this.store.checkPlan(plan)
      this.#verifyQuarantineKeeps(checkedRoot, plan)
      if (!plan.operationCount || plan.operationCount !== summarizePlan(plan.operations).selectedCount) throw new ButlerError('SFB_PLAN_EMPTY', '请至少选择一个可执行的文件。')
      if (this.store.planForBatch(plan.id)) throw new ButlerError('SFB_PLAN_USED', '此计划已有执行记录。')
      const token = randomBytes(32).toString('base64url')
      const createdAt = Date.now()
      const expiresAt = Math.min(plan.expiresAt, createdAt + 90_000)
      this.store.addApproval({
        tokenHash: digestToken(token), rootRevision: checkedRoot.revision, planId, planDigest: plan.digest, ownerId,
        rootId: plan.rootId, createdAt, expiresAt,
      })
      return { token, expiresAt, ...summarizePlan(plan.operations) }
    })
  }

  #checkRoot(id: string, checked: Root) {
    const root = this.writable(id)
    if (root.id !== checked.id || root.revision !== checked.revision || root.identity !== checked.identity) {
      throw new ButlerError('SFB_PLAN_MISMATCH', '目录授权已变化。')
    }
    return root
  }

  receipt(planId: string, expectedDigest: string, token: string, ownerId: string) {
    const record = this.store.approval(digestToken(token))
    if (!record || record.data.ownerId !== ownerId || record.data.planId !== planId) {
      throw new ButlerError('SFB_APPROVAL_REQUIRED', '审批无效或归属其他用户。')
    }
    const { data, batchId } = record
    // A consumed approval can only identify its original batch, never authorize a new one.
    if (batchId) {
      if (data.planDigest !== expectedDigest) throw new ButlerError('SFB_PLAN_MISMATCH', '审批与预览不匹配。')
      return this.batch(batchId)
    }
    if (data.expiresAt <= Date.now()) throw new ButlerError('SFB_APPROVAL_EXPIRED', '审批已过期，请重新确认。')
    if (data.planDigest !== expectedDigest || this.store.planSummary(planId)?.digest !== expectedDigest) {
      if (!this.store.planSummary(planId)) throw new ButlerError('SFB_PLAN_NOT_FOUND', '计划不存在或授权已撤销。')
      throw new ButlerError('SFB_PLAN_MISMATCH', '预览已变化，请重新确认。')
    }
    if (this.writable(data.rootId).revision !== data.rootRevision) {
      throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录权限已变化。')
    }
    return null
  }

  start(planId: string, expectedDigest: string, token: string, ownerId: string) {
    if (this.#closed) throw new ButlerError('SFB_CANCELLED', '插件正在卸载。')
    if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) {
      throw new ButlerError('SFB_APPROVAL_REQUIRED', '需要可信用户确认。')
    }
    const hash = digestToken(token)
    const receipt = () => this.receipt(planId, expectedDigest, token, ownerId)
    const previous = receipt()
    if (previous) return previous
    const checkedRoot = this.writable(this.#plan(planId, expectedDigest).rootId)
    this.#writableCapability(checkedRoot)
    const lock = this.guard.lock(this.#lockPath)
    if (lock === undefined) {
      const prior = receipt()
      if (prior) return prior
      throw new ButlerError('SFB_BUSY', '另一个整理批次正在执行，请先查询原审批状态。', true)
    }
    try {
      const prior = receipt()
      if (prior) { closeSync(lock); return prior }
      this.#recoverInterrupted()
      const outcome = this.store.transaction(() => {
        const existing = receipt()
        if (existing) return { existing }
        const approval = this.store.approval(hash)!.data
        const plan = this.#plan(planId, expectedDigest)
        const root = this.#checkRoot(plan.rootId, checkedRoot)
        this.store.checkPlan(plan)
        this.#verifyQuarantineKeeps(root, plan)
        if (root.id !== approval.rootId) throw new ButlerError('SFB_PLAN_MISMATCH', '目录授权已变化。')
        if (this.store.planForBatch(plan.id)) throw new ButlerError('SFB_PLAN_USED', '此计划已有执行记录。')
        const selected = plan.operations.filter((operation) => operation.selected && operation.type !== 'SKIP' && operation.target)
        if (!selected.length || selected.length !== plan.operationCount) {
          throw new ButlerError('SFB_PLAN_EMPTY', '计划中没有有效操作。')
        }
        const batch: Batch = {
          id: randomUUID(), planId, planDigest: plan.digest, rootId: root.id, rootPath: root.path,
          scanId: plan.scanId, ruleVersion: plan.ruleVersion, startedAt: Date.now(),
          kind: plan.undoBatchId ? 'undo' : 'organize', reversesBatchId: plan.undoBatchId,
          ...summarizePlan(plan.operations), rootRevision: root.revision,
          status: 'running', operationCount: plan.operations.length, successCount: 0, failedCount: 0,
          skippedCount: plan.operations.length - selected.length, recoveryCount: 0,
        }
        this.store.beginBatch(batch, plan.operations.map((operation) => ({
          operation, state: operation.selected ? 'pending' : 'skipped',
          code: operation.selected ? undefined : operation.conflict,
        })))
        this.store.consumeApproval(hash, batch.id)
        return { batch }
      })
      if (outcome.existing) { closeSync(lock); return outcome.existing }
      const { batch } = outcome
      const finished = setImmediate().then(() => this.#run(batch, lock)).finally(() => {
        closeSync(lock)
        this.#active = undefined
      })
      void finished.catch(() => {})
      this.#active = { batchId: batch.id, finished }
      this.log('info', 'batch-start', { batchId: batch.id, kind: batch.kind })
      return batch
    } catch (error) {
      closeSync(lock)
      throw error
    }
  }

  #result(batch: Batch, entry: JournalEntry, committed: string): JournalEntry {
    if (entry.operation.reversesId) {
      const original = this.store.journalEntry(entry.operation.reversesId)
      if (!original || original.batchId !== batch.reversesBatchId || original.data.state !== 'succeeded') {
        return { ...entry, state: 'needs_recovery', code: 'SFB_UNDO_CONFLICT', finishedAt: Date.now() }
      }
      this.store.saveEntry({ ...original.data, state: 'undone', undoneAt: Date.now() })
    }
    return { ...entry, state: 'succeeded', finishedAt: Date.now(), committedFingerprint: committed }
  }

  #verifyQuarantineKeeps(root: Root, plan: Plan, groupIds?: Set<string>) {
    if (!plan.duplicateQuarantine) return
    const keeps = new Map((plan.quarantineKeeps ?? []).map((keep) => [keep.groupId, keep]))
    const needed = groupIds ?? new Set(plan.operations
      .filter((operation) => operation.selected && operation.type !== 'SKIP')
      .map((operation) => operation.quarantineGroupId)
      .filter((id): id is string => Boolean(id)))
    for (const groupId of needed) {
      const keep = keeps.get(groupId)
      if (!keep) throw new ButlerError('SFB_FILE_CHANGED', '隔离预览缺少保留原件记录，请重新查重。')
      try {
        if (this.guard.status(root, keep.source) !== keep.fingerprint) {
          throw new ButlerError('SFB_FILE_CHANGED', '建议保留的原文件已变化或缺失，已停止隔离，请重新扫描并查重。')
        }
      } catch (error) {
        if (error instanceof ButlerError && error.code === 'SFB_FILE_CHANGED') throw error
        throw new ButlerError('SFB_FILE_CHANGED', '建议保留的原文件已变化或缺失，已停止隔离，请重新扫描并查重。')
      }
    }
  }

  #validateUndo(batch: Batch, operation: Operation) {
    if (batch.kind !== 'undo') return
    const prior = operation.reversesId && this.store.journalEntry(operation.reversesId)
    if (!prior || prior.batchId !== batch.reversesBatchId || prior.data.state !== 'succeeded' ||
        prior.data.operation.source !== operation.target || prior.data.operation.target !== operation.source ||
        prior.data.committedFingerprint !== operation.fingerprint) {
      throw new ButlerError('SFB_UNDO_CONFLICT', '原记录已撤销或恢复依据已变化。')
    }
  }

  #failure(entry: JournalEntry, error: unknown): JournalEntry {
    const code = errorCode(error)
    const state = code === 'SFB_NEEDS_RECOVERY' ? 'needs_recovery' :
      ['SFB_TARGET_EXISTS', 'SFB_FILE_CHANGED', 'SFB_CANCELLED', 'SFB_UNDO_CONFLICT',
        'SFB_RECOVERY_REQUIRED'].includes(code) ? 'skipped' : 'failed'
    return { ...entry, state, code, finishedAt: Date.now() }
  }

  async #run(batch: Batch, lock: number) {
    try {
      const entries = this.store.journal(batch.id)
      const created = new Map<string, string>()
      const blocked = this.store.unresolvedPaths()
      let stopCode: string | undefined
      for (const entry of entries) {
        if (entry.state !== 'pending') continue
        await setImmediate()
        const prepared: JournalEntry = { ...entry, state: 'prepared', startedAt: Date.now() }
        let result: JournalEntry | undefined
        const admitted = this.store.transaction(() => {
          if (this.#closed || this.store.batchCancelled(batch.id) || !this.store.root(batch.rootId)?.allowWrite) return
          const root = this.writable(batch.rootId)
          if (root.revision !== batch.rootRevision) return
          try {
            const plan = this.store.planSummary(batch.planId)
            if (!plan || plan.root_id !== root.id || plan.digest !== batch.planDigest) {
              throw new ButlerError('SFB_PLAN_MISMATCH', '目录或计划已变化。')
            }
            const target = entry.operation.target!
            const sourcePath = pathKey(resolve(root.path, entry.operation.source))
            const targetPath = pathKey(resolve(root.path, target))
            if ([...blocked].some((path) => overlaps(path, sourcePath) || overlaps(path, targetPath))) {
              throw new ButlerError('SFB_RECOVERY_REQUIRED', '此路径已有待核实记录。')
            }
            this.#validateUndo(batch, entry.operation)
            if (entry.operation.quarantineGroupId) {
              const fullPlan = this.store.plan(batch.planId)
              if (!fullPlan) throw new ButlerError('SFB_PLAN_MISMATCH', '目录或计划已变化。')
              this.#verifyQuarantineKeeps(root, fullPlan, new Set([entry.operation.quarantineGroupId]))
            }
          } catch (error) {
            if (!(error instanceof ButlerError)) throw error
            result = this.#failure(entry, error)
            return
          }
          // The committed intent admits this item under the current policy.
          // Revocation can complete while it runs and prevents future intents.
          this.store.saveEntry(prepared)
          this.store.recordPrivateName(batch.rootPath, entry.operation)
          return root
        })
        if (!admitted && !result) break
        let committed: string | undefined
        if (admitted) {
          try { committed = await this.guard.move(admitted, entry.operation, lock, created) } catch (error) {
            result = this.#failure(prepared, error)
          }
        }
        const recorded = this.store.transaction(() => {
          const outcome = result ?? this.#result(batch, prepared, committed!)
          this.store.saveEntry(outcome)
          this.#increment(batch, outcome)
          this.store.saveBatch(batch)
          return outcome
        })
        if (recorded.state === 'needs_recovery') {
          blocked.add(pathKey(resolve(batch.rootPath, entry.operation.source)))
          blocked.add(pathKey(resolve(batch.rootPath, entry.operation.target!)))
        }
        if (recorded.code && ['SFB_SANDBOX_UNAVAILABLE', 'SFB_SANDBOX_SETUP_FAILED'].includes(recorded.code)) {
          stopCode = recorded.code
          break
        }
      }
      const cancelled = this.#closed || this.store.batchCancelled(batch.id) || !this.store.root(batch.rootId)?.allowWrite ||
        this.store.root(batch.rootId)?.revision !== batch.rootRevision
      this.#finish(batch, cancelled ? 'SFB_CANCELLED' : stopCode)
    } catch {
      // Keep prepared operations durable. Recovery checks their paths after
      // acquiring the interprocess lock and never resubmits the mutation.
      try { this.#recoverInterrupted() } catch { this.log('error', 'database-unavailable', { batchId: batch.id }) }
    }
  }

  #increment(batch: Batch, entry: JournalEntry) {
    if (entry.state === 'succeeded' || entry.state === 'undone') batch.successCount++
    if (entry.state === 'failed') batch.failedCount++
    if (entry.state === 'skipped') batch.skippedCount++
    if (entry.state === 'needs_recovery') batch.recoveryCount++
  }

  #finish(batch: Batch, interrupted?: string, inspect?: 'prepared' | 'needs_recovery') {
    this.store.transaction(() => {
      batch.successCount = batch.failedCount = batch.skippedCount = batch.recoveryCount = 0
      let selectedSkipped = false
      if (interrupted === 'SFB_INTERRUPTED') batch.interrupted = true
      for (let entry of this.store.journal(batch.id)) {
        const inspecting = entry.state === inspect && this.store.resolution(entry.operation.id)?.state !== 'resolved_manual'
        if (inspecting) {
          entry = this.#inspectRecovery(batch, entry)
          this.store.saveEntry(entry)
        }
        if (entry.state === 'pending') {
          entry.state = 'skipped'
          entry.code = interrupted ?? 'SFB_INTERRUPTED'
          this.store.saveEntry(entry)
        }
        if (entry.state === 'skipped' && entry.operation.selected) selectedSkipped = true
        this.#increment(batch, entry)
        this.store.settle(batch, entry, inspecting)
      }
      if (batch.finishedAt) batch.lastReconciledAt = Date.now()
      batch.finishedAt ??= Date.now()
      batch.status = batch.status === 'cancelled' || interrupted === 'SFB_CANCELLED' || this.store.batchCancelled(batch.id) ? 'cancelled' :
        batch.recoveryCount || batch.failedCount || selectedSkipped
          ? (batch.successCount ? 'partial' : 'failed') : 'completed'
      this.store.saveBatch(batch)
    })
    this.log(batch.status === 'failed' ? 'error' : batch.status === 'partial' ? 'warn' : 'info', 'batch-finished', {
      batchId: batch.id, status: batch.status, success: batch.successCount, failed: batch.failedCount,
      skipped: batch.skippedCount, needsRecovery: batch.recoveryCount,
    })
  }

  #observe(root: Root | undefined, path: string | null, expected: string, target = false) {
    if (!path) return { state: 'not_applicable' }
    if (!root || root.needsReauthorization) return { state: 'unavailable' }
    try {
      const actual = this.guard.status(root, path)
      const matches = target ? sameAfterMove(expected, actual) : expected === actual
      return { state: matches ? 'matches' : 'differs', actual }
    } catch (error) {
      return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' }
    }
  }

  #inspectRecovery(batch: Batch, entry: JournalEntry) {
    const unresolved: JournalEntry = {
      ...entry, state: 'needs_recovery', code: 'SFB_NEEDS_RECOVERY', finishedAt: Date.now(),
    }
    const root = this.store.root(batch.rootId)
    if (!root || root.needsReauthorization || !entry.operation.target) return unresolved
    const { source, target, fingerprint } = entry.operation
    const from = this.#observe(root, source, fingerprint)
    const to = this.#observe(root, target, fingerprint, true)
    if (from.state === 'missing' && to.state === 'matches') return this.#result(batch, entry, to.actual!)
    if (from.state === 'matches' && to.state === 'missing') {
      return { ...entry, state: 'skipped', code: 'SFB_INTERRUPTED', finishedAt: Date.now() } as JournalEntry
    }
    return unresolved
  }

  #recoverInterrupted() {
    for (const batch of this.store.activeBatches()) this.#finish(batch, 'SFB_INTERRUPTED', 'prepared')
  }

  reconcile(id: string) {
    const lock = this.guard.lock(this.#lockPath)
    if (lock === undefined) throw new ButlerError('SFB_BUSY', '请等待正在执行的批次。', true)
    try {
      this.#recoverInterrupted()
      const batch = this.batch(id)
      this.#finish(batch, undefined, 'needs_recovery')
      return this.batch(id)
    } finally {
      closeSync(lock)
    }
  }

  inspect(id: string, offset: number, limit: number) {
    const batch = this.batch(id)
    const root = this.store.root(batch.rootId)
    this.store.releaseExpired()
    const entries = this.store.journal(id, offset, limit).map(({ operation, committedFingerprint, ...entry }) => {
      const { fingerprint, ...visible } = operation
      return {
        ...entry, resolution: this.store.resolution(operation.id), operation: visible, sourceState: this.#observe(root, operation.source, fingerprint).state,
        targetState: this.#observe(root, operation.target, committedFingerprint ?? fingerprint, true).state,
      }
    })
    const canRetry = !!root && !root.needsReauthorization && !!batch.finishedAt && this.store.journal(id).some((row) =>
      row.state === 'skipped' && row.code === 'SFB_INTERRUPTED' && row.operation.selected && row.operation.target &&
        ['ready','preview'].includes(String(this.store.resolution(row.operation.id)?.state)))
    return { ...batch, entries, canRetry }
  }

  expireOwner(owner: string) {
    for (const [key, item] of this.#observations) if (item.owner === owner) this.#observations.delete(key)
  }

  abandon(id: string, version: number, owner: string) {
    return this.store.transaction(() => {
      const row = this.store.journalEntry(id)
      if (!owner || !row || row.data.state !== 'skipped' || row.data.code !== 'SFB_INTERRUPTED' ||
          !this.store.root(this.batch(row.batchId).rootId) || !this.batch(row.batchId).finishedAt) throw this.store.staleRecovery()
      this.store.closeRecovery(id, version, false, { actor: digestToken(owner), at: Date.now() })
      return { abandoned: true }
    })
  }

  #evidence(id: string) {
    const entry = this.store.journalEntry(id)
    const state = this.store.resolution(id)
    if (!entry || entry.data.state !== 'needs_recovery' || state?.state !== 'uncertain' || this.store.activeBatches().length) {
      throw this.store.staleRecovery()
    }
    const batch = this.batch(entry.batchId)
    const root = this.store.root(batch.rootId)
    const { source, target, fingerprint } = entry.data.operation
    if (!root || root.needsReauthorization || !batch.finishedAt || !target || root.path !== batch.rootPath) throw this.store.staleRecovery()
    const from = this.#observe(root, source, fingerprint)
    const to = this.#observe(root, target, fingerprint, true)
    const sameIdentity = from.actual?.split(':', 2).join(':') === fingerprint.split(':', 2).join(':')
    if (from.state !== 'differs' || !sameIdentity || from.actual?.split(':')[5] !== fingerprint.split(':')[5] || to.state !== 'missing') throw this.store.staleRecovery()
    const version = Number(state.version)
    return { version, source, target, original: fingerprint, observed: from.actual, revision: root.revision }
  }

  observeManual(id: string, owner: string) {
    if (!owner) throw this.store.staleRecovery()
    const evidence = this.#evidence(id)
    const token = randomUUID()
    while (this.#observations.size >= 128) this.#observations.delete(this.#observations.keys().next().value!)
    this.#observations.set(token, { owner, id, hash: digestToken(JSON.stringify(evidence)), expires: Date.now() + 60_000 })
    return { token, source: evidence.source, target: evidence.target, originalSize: evidence.original.split(':')[2],
      currentSize: evidence.observed!.split(':')[2], sourceState: 'differs', targetState: 'missing' }
  }

  closeManual(id: string, owner: string, token: string) {
    const grant = this.#observations.get(token)
    if (!grant || grant.owner !== owner || grant.id !== id) throw this.store.staleRecovery()
    this.#observations.delete(token)
    const lock = this.guard.lock(this.#lockPath)
    if (lock === undefined) throw new ButlerError('SFB_BUSY', '请等待正在执行的批次。', true)
    try {
      return this.store.transaction(() => {
        const evidence = this.#evidence(id)
        if (grant.expires <= Date.now() || grant.hash !== digestToken(JSON.stringify(evidence))) throw this.store.staleRecovery()
        this.store.closeRecovery(id, evidence.version, true, { actor: digestToken(owner), reason: 'source_changed_target_missing',
          observed: grant.hash, at: Date.now() })
        return { state: 'resolved_manual' }
      })
    } finally { closeSync(lock) }
  }

  retryPreview(id: string) {
    return this.store.transaction(() => this.#retryPreview(id))
  }

  #retryPreview(id: string) {
    this.store.releaseExpired()
    const batch = this.batch(id)
    const root = this.store.root(batch.rootId)
    if (!root || root.needsReauthorization || !batch.finishedAt) {
      throw new ButlerError('SFB_RECOVERY_REQUIRED', '需先结束批次并授权原目录。')
    }
    const entries = this.store.journal(id)
    for (const entry of entries) {
      const state = this.store.resolution(entry.operation.id)
      if (state?.state === 'preview') return this.store.plan(String(state.plan_id))!
      if (state?.state === 'running') throw this.store.staleRecovery()
    }
    const changes = entries.filter(({ state, code, operation }) =>
      state === 'skipped' && code === 'SFB_INTERRUPTED' && operation.selected && operation.target &&
      this.store.resolution(operation.id)?.state === 'ready')
    if (!changes.length) throw new ButlerError('SFB_PLAN_EMPTY', '没有确认未执行的操作可供重新预览。')
    const operations = changes.map(({ operation }) => ({ ...operation, id: randomUUID(), retryOfOperationId: operation.id,
      retryVersion: Number(this.store.resolution(operation.id)!.version) + 1 }))
    const originPlan = this.store.plan(batch.planId)
    const createdAt = Date.now()
    const plan = editPlan(this.guard, root, sealPlan({
      id: randomUUID(), rootId: root.id, rootRevision: root.revision, retryBatchId: batch.id, scanId: batch.scanId, ruleVersion: batch.ruleVersion,
      createdAt, expiresAt: createdAt + this.ttlSeconds * 1000, operations,
      warnings: ['此预览仅包含原批次中已确认未执行的操作。'],
      operationCount: operations.length, totalBytes: operations.reduce((sum, operation) => sum + operation.size, 0),
      ...(batch.reversesBatchId && { undoBatchId: batch.reversesBatchId }),
      ...(originPlan?.duplicateQuarantine && { duplicateQuarantine: true as const, quarantineKeeps: originPlan.quarantineKeeps }),
    }), [])
    this.store.reserveRetry(plan)
    this.store.addPlan(plan)
    return plan
  }

  undoPreview(batchId: string) {
    const batch = this.batch(batchId)
    if (batch.kind !== 'organize' || !batch.finishedAt) {
      throw new ButlerError('SFB_UNDO_CONFLICT', '仅可撤销已结束的整理批次。')
    }
    const root = this.store.root(batch.rootId)
    if (!root || root.needsReauthorization) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '请先确认原目录授权。')
    const targets = new Targets(this.guard, root)
    const operations = this.store.journal(batchId).filter((row) => row.committedFingerprint && row.operation.target)
      .reverse().map((row): Operation => {
        const source = row.operation.target!
        const target = row.operation.source
        let conflict: string | undefined
        let parents: Operation["parents"]
        try {
          if (row.state !== 'succeeded' || this.guard.excluded(root, target, true) ||
              this.guard.status(root, source) !== row.committedFingerprint) {
            throw new ButlerError('SFB_UNDO_CONFLICT', '整理后的文件已变化或已撤销。')
          }
          conflict = targets.check(target)
          if (!conflict) parents = this.guard.preflight(root, source, target)
        } catch (error) {
          conflict = errorCode(error)
        }
        return {
          id: randomUUID(), fileId: row.operation.fileId, source, target,
          type: conflict ? 'SKIP' : dirname(source) === dirname(target) ? 'RENAME' : 'MOVE',
          reason: conflict ? '恢复条件不满足' : '恢复到整理前的位置',
          fingerprint: row.committedFingerprint!, confidence: 1, size: row.operation.size,
          selected: !conflict, conflict, parents, reversesId: row.operation.id, contentDerived: row.operation.contentDerived,
        }
      })
    const createdAt = Date.now()
    const plan = sealPlan({
      id: randomUUID(), scanId: batch.scanId, rootId: batch.rootId, rootRevision: root.revision, ruleVersion: batch.ruleVersion,
      createdAt, expiresAt: createdAt + this.ttlSeconds * 1000, operations, warnings: [],
      operationCount: operations.filter((operation) => operation.selected).length,
      totalBytes: operations.reduce((sum, op) => sum + (op.selected ? op.size : 0), 0),
      undoBatchId: batchId,
    })
    this.store.transaction(() => {
      const current = this.store.root(root.id)
      if (!current || current.revision !== root.revision) {
        throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录授权已变化。')
      }
      this.store.addPlan(plan)
    })
    return plan
  }

  batch(id: string) {
    const batch = this.store.batch(id)
    if (!batch) throw new ButlerError('SFB_BATCH_NOT_FOUND', '操作记录不存在。')
    return batch
  }

  cancel(id: string) {
    return this.store.requestBatchCancel(id)
  }

  cleanup() {
    return this.store.cleanupHistory(Date.now() - this.retentionDays * 86_400_000)
  }

  async close() {
    this.#closed = true
    await this.#active?.finished
  }

  async wait(id: string) {
    if (this.#active?.batchId === id) await this.#active.finished
    return this.batch(id)
  }
}
