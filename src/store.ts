import { randomUUID } from 'node:crypto'
import { summarizePlan } from './plans.js'
import type { Filters, SearchSort } from './scope.js'
import { changed, filters, makeScope, matchesFilter, rulesRevision } from './scope.js'
import { closeSync, constants, openSync, statfsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Guard } from './guard.js'
import { createBackup, listBackups, privatePath, schemaVersion, stateDatabase, stateFailure } from './state.js'
import { ButlerError } from './types.js'
import type { Approval, Batch, FileRecord, JournalEntry, Operation, Plan, Root, Rule, Scan } from './types.js'

const scanTimeout = 120_000
const effectiveStatus = `CASE WHEN json_extract(s.data,'$.status') IN ('pending','running')
  AND (heartbeat < ? OR json_extract(s.data,'$.invalidated')=1)
  THEN CASE WHEN cancel_requested OR json_extract(s.data,'$.invalidated')=1 THEN 'cancelled' ELSE 'failed' END
  ELSE json_extract(s.data,'$.status') END`

export class Store {
  readonly #db: DatabaseSync
  readonly #lock: number
  readonly #databaseDir: string
  readonly restored: boolean

  constructor(readonly path: string, readonly guard: Guard) {
    const lock = guard.lock(join(path, 'state.lock'), true)
    if (lock === undefined) throw new ButlerError('SFB_BUSY', '正在恢复数据库，请稍后重试。', true)
    this.#lock = lock
    let db: DatabaseSync | undefined
    let upgradeLock: number | undefined
    try {
      const deadline = Date.now() + 1500
      const wait = new Int32Array(new SharedArrayBuffer(4))
      while ((upgradeLock = guard.lock(join(path, 'migration.lock'))) === undefined) {
        if (Date.now() >= deadline) throw new ButlerError('SFB_BUSY', '另一个窗口正在升级，请稍后重试。', true)
        Atomics.wait(wait, 0, 0, 30)
      }
      const { file, restored } = stateDatabase(path)
      this.#databaseDir = dirname(file)
      this.restored = restored
      if (!restored) this.#createDatabaseFile(file)
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try { privatePath(file + suffix, false) } catch (error) {
          if (suffix === '' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      this.#db = db = new DatabaseSync(file)
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;')
      const version = this.#version()
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
        throw new ButlerError('SFB_STATE_CORRUPT', 'SQLite 完整性检查失败。')
      }
      if (version !== schemaVersion) {
        try {
          if (version) {
            const space = statfsSync(path)
            const bytes = Number(db.prepare('PRAGMA page_count').get()?.page_count) * Number(db.prepare('PRAGMA page_size').get()?.page_size)
            if (space.bavail * space.bsize < bytes * 5) throw new ButlerError('SFB_STATE_MIGRATION', '升级空间不足，请先释放磁盘空间。')
            this.#backup('migration')
          }
          this.transaction(() => {
            const current = this.#version()
            if (current === 0) this.#createIndexSchema()
            if (current < 2) this.#createJournalSchema()
            if (current < 3) this.#createPrivacySchema()
            if (current < 4) this.#upgradeIndex()
          })
        } catch (error) {
          if (error instanceof ButlerError && error.code === 'SFB_BUSY') throw error
          throw stateFailure(error) ?? new ButlerError('SFB_STATE_MIGRATION', '数据库升级未完成。请检查可用空间或选择备份恢复。')
        }
      }
      db.exec('PRAGMA journal_mode=WAL;')
      this.transaction(() => {
        const update = db!.prepare("UPDATE roots SET data=json_set(data,'$.revision',?) WHERE id=?")
        for (const row of db!.prepare("SELECT id FROM roots WHERE json_extract(data,'$.revision') IS NULL").all()) {
          update.run(randomUUID(), row.id!)
        }
      })
    } catch (error) {
      try { db?.close() } finally { closeSync(lock) }
      throw stateFailure(error) ?? error
    } finally {
      if (upgradeLock !== undefined) closeSync(upgradeLock)
    }
  }

  #createDatabaseFile(file: string) {
    try {
      closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }

  #version() {
    const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version)
    if (!Number.isInteger(version) || version < 0 || version > schemaVersion) {
      throw new ButlerError('SFB_STATE_VERSION', 'SQLite 数据版本不受支持。')
    }
    return version
  }

  #backup(kind: 'daily' | 'migration', automatic = false) {
    const lock = this.guard.lock(join(this.path, 'backup.lock'))
    if (lock === undefined) {
      if (automatic) return
      throw new ButlerError('SFB_BUSY', '正在生成数据库备份，请稍后重试。', true)
    }
    try {
      if (automatic && listBackups(this.#databaseDir, false).some((item) => item.kind === kind && Date.now() - item.createdAt < 86_400_000)) return
      return createBackup(this.#db, this.#databaseDir, kind)
    } finally {
      closeSync(lock)
    }
  }

  backup(automatic = false) {
    return this.#backup('daily', automatic)
  }

  #createIndexSchema() {
    this.#db.exec(`
      CREATE TABLE roots (id TEXT PRIMARY KEY, canonical_path TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE scans (
        id TEXT PRIMARY KEY, root_id TEXT NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
        started_at INTEGER NOT NULL, heartbeat INTEGER NOT NULL,
        cancel_requested INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
      );
      CREATE INDEX scans_by_root ON scans(root_id, started_at DESC);
      CREATE TABLE entries (
        scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
        relative_path TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (scan_id, relative_path COLLATE BINARY)
      );
      CREATE TABLE rules (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
      CREATE TABLE plans (
        id TEXT PRIMARY KEY, scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX plans_by_expiry ON plans(expires_at);

    `)
  }

  #createJournalSchema() {
    this.#db.exec(`
      ALTER TABLE plans RENAME TO old_plans;
      CREATE TABLE plans (
        id TEXT PRIMARY KEY, root_id TEXT NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL
      );
      INSERT INTO plans SELECT p.id, s.root_id, p.expires_at, json_extract(p.data, '$.digest'), p.data
        FROM old_plans p JOIN scans s ON s.id=p.scan_id;
      DROP TABLE old_plans;
      CREATE INDEX plans_by_expiry ON plans(expires_at);
      CREATE INDEX plans_by_root ON plans(root_id, expires_at DESC);
      CREATE TABLE approvals (
        token_hash TEXT PRIMARY KEY, plan_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        batch_id TEXT, data TEXT NOT NULL
      );
      CREATE INDEX approvals_by_expiry ON approvals(expires_at);
      CREATE TABLE batches (
        id TEXT PRIMARY KEY, plan_id TEXT NOT NULL UNIQUE, root_id TEXT NOT NULL,
        started_at INTEGER NOT NULL, finished_at INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0,
        data TEXT NOT NULL
      );
      CREATE INDEX history_by_root ON batches(root_id, started_at DESC);
      CREATE INDEX history_by_start ON batches(started_at DESC);
      CREATE TABLE operation_journal (
        id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX journal_by_batch ON operation_journal(batch_id, ordinal);
      CREATE INDEX journal_by_state ON operation_journal(state);
      PRAGMA user_version=2;
    `)
  }

  #createPrivacySchema() {
    this.#db.exec(`
      CREATE TABLE private_names (path TEXT NOT NULL, identity TEXT NOT NULL, PRIMARY KEY(path, identity));
      CREATE INDEX private_name_identities ON private_names(identity);
      PRAGMA user_version=3;
    `)
    for (const row of this.#db.prepare(`
      SELECT j.data AS entry, b.data AS batch FROM operation_journal j JOIN batches b ON j.batch_id=b.id
      WHERE json_extract(j.data, '$.operation.contentDerived')=1 AND json_extract(j.data, '$.startedAt') IS NOT NULL
    `).iterate()) {
      const operation = decode<JournalEntry>(row.entry)!.operation
      this.recordPrivateName(decode<Batch>(row.batch)!.rootPath, operation)
    }
  }

  #upgradeIndex() {
    const db = this.#db
    db.exec(`
      ALTER TABLE entries ADD COLUMN file_id TEXT;
      ALTER TABLE entries ADD COLUMN name_lower TEXT;
      ALTER TABLE entries ADD COLUMN extension TEXT;
      ALTER TABLE entries ADD COLUMN category TEXT;
      ALTER TABLE entries ADD COLUMN size INTEGER;
      ALTER TABLE entries ADD COLUMN modified_at INTEGER;
      ALTER TABLE entries ADD COLUMN identity TEXT;
      ALTER TABLE scans ADD COLUMN generation TEXT;
      ALTER TABLE scans ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE scans ADD COLUMN summary TEXT;
      ALTER TABLE plans ADD COLUMN summary TEXT;
      ALTER TABLE plans ADD COLUMN scan_id TEXT;
      CREATE TABLE instance (id INTEGER PRIMARY KEY CHECK(id=1), uuid TEXT NOT NULL, privacy INTEGER NOT NULL);
      CREATE TRIGGER track_privacy AFTER INSERT ON private_names BEGIN UPDATE instance SET privacy=privacy+1; END;
      CREATE TRIGGER remove_privacy AFTER DELETE ON private_names BEGIN UPDATE instance SET privacy=privacy+1; END;
      CREATE TRIGGER update_privacy AFTER UPDATE ON private_names BEGIN UPDATE instance SET privacy=privacy+1; END;
      CREATE TABLE recovery (
        original_id TEXT PRIMARY KEY REFERENCES operation_journal(id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
        state TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        plan_id TEXT, follow_id TEXT, follow_batch TEXT, evidence TEXT
      );
      CREATE INDEX recovery_batch ON recovery(batch_id, state);
      CREATE INDEX recovery_follow ON recovery(follow_id);
      CREATE INDEX recovery_plan ON recovery(plan_id);
    `)
    db.prepare('INSERT INTO instance VALUES (1, ?, 0)').run(randomUUID())
    const set = db.prepare(`UPDATE entries SET file_id=?,name_lower=?,extension=?,category=?,size=?,modified_at=?,identity=? WHERE rowid=?`)
    const page = db.prepare('SELECT rowid,data FROM entries WHERE rowid>? ORDER BY rowid LIMIT 512')
    let from = 0
    for (;;) {
      const entries = page.all(from)
      if (!entries.length) break
      for (const row of entries) {
        const file = decode<FileRecord>(row.data)!
        from = Number(row.rowid)
        set.run(...scalars(file), from)
      }
    }
    db.exec(`
      CREATE INDEX entries_by_path ON entries(scan_id,kind,relative_path COLLATE BINARY);
      CREATE INDEX entries_by_type ON entries(scan_id,kind,extension,relative_path COLLATE BINARY);
      CREATE INDEX entries_by_category ON entries(scan_id,kind,category,relative_path COLLATE BINARY);
      CREATE INDEX entries_by_time ON entries(scan_id,kind,modified_at);
      CREATE UNIQUE INDEX entries_by_id ON entries(scan_id,file_id);
      CREATE INDEX plans_by_scan ON plans(scan_id);
    `)
    for (const row of db.prepare('SELECT id,data FROM scans').all()) {
      const scan = decode<Scan>(row.data)!
      if (['completed','partial'].includes(scan.status)) {
        const counts = this.counts(scan.id)
        if (Object.values(counts).reduce((a,b) => a+b, 0) !== scan.files) throw new Error('scan count mismatch')
        scan.generation = randomUUID()
        db.prepare('UPDATE scans SET data=?,generation=?,sealed=1,summary=? WHERE id=?')
          .run(JSON.stringify(scan), scan.generation, JSON.stringify(counts), scan.id)
      }
    }
    const update = db.prepare('UPDATE plans SET scan_id=?,summary=? WHERE id=?')
    for (const row of db.prepare('SELECT id,data FROM plans').iterate()) {
      const plan = decode<Plan>(row.data)!
      update.run(plan.scanId, planSummary(plan), plan.id)
    }
    db.prepare(`INSERT INTO recovery(original_id,batch_id,state,version,updated_at)
      SELECT id,batch_id,CASE state WHEN 'needs_recovery' THEN 'uncertain' ELSE 'ready' END,1,?
      FROM operation_journal WHERE state='needs_recovery' OR (state='skipped' AND json_extract(data,'$.code')='SFB_INTERRUPTED'
        AND json_extract(data,'$.operation.selected')=1)`).run(Date.now())
    if (db.prepare('PRAGMA foreign_key_check').get() || db.prepare('SELECT 1 FROM entries WHERE file_id IS NULL LIMIT 1').get() ||
        db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('migration integrity')
    db.exec('PRAGMA user_version=4')
  }

  transaction<T>(work: () => T, read = false) {
    this.#db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      if (result && typeof result === 'object' && 'then' in result && typeof result.then === 'function') {
        throw new TypeError('SQLite transactions require synchronous work.')
      }
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.#db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  impact(id: string) {
    const row = this.#db.prepare(`
      SELECT count(*) AS scans, sum(CASE WHEN (${effectiveStatus}) IN ('pending','running') THEN 1 ELSE 0 END) AS running
      FROM scans s WHERE root_id=? AND json_extract(data,'$.invalidated') IS NULL
    `).get(Date.now() - scanTimeout, id)!
    const plans = this.#db.prepare(`SELECT count(*) AS n FROM plans WHERE root_id=? AND expires_at>?
      AND id NOT IN (SELECT plan_id FROM batches)`).get(id, Date.now())!
    return { scans: Number(row.scans), running: Number(row.running), plans: Number(plans.n) }
  }

  updateRoot(id: string, expected: string | undefined, merge: (root: Root) => Root) {
    return this.transaction(() => {
      const current = this.root(id)
      if (!current || current.needsReauthorization) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录未授权。')
      if (!expected || expected !== current.revision) {
        throw new ButlerError('SFB_ROOT_STALE', '其他窗口已更新权限，本次未保存。')
      }
      const root = merge(current)
      if (JSON.stringify(current) === JSON.stringify(root)) return { root, changed: false }
      const rescan = root.maxDepth !== current.maxDepth || JSON.stringify(root.exclude) !== JSON.stringify(current.exclude)
      root.revision = randomUUID()
      this.#db.prepare('UPDATE roots SET data=? WHERE id=?').run(JSON.stringify(root), root.id)
      this.#invalidateRoot(id, rescan)
      this.releaseExpired()
      return { root, changed: true }
    })
  }

  #invalidateRoot(id: string, rescan: boolean) {
    this.#db.prepare('DELETE FROM approvals WHERE batch_id IS NULL AND plan_id IN (SELECT id FROM plans WHERE root_id=?)').run(id)
    this.#db.prepare('DELETE FROM plans WHERE root_id=? AND id NOT IN (SELECT plan_id FROM batches WHERE finished_at IS NULL)').run(id)
    this.#db.prepare(`UPDATE scans SET cancel_requested=1, data=json_set(data,'$.invalidated',json('true'),'$.status',
      CASE WHEN json_extract(data,'$.status') IN ('pending','running') THEN 'cancelled' ELSE json_extract(data,'$.status') END)
      WHERE root_id=? AND (? OR json_extract(data,'$.status') IN ('pending','running'))`).run(id, Number(rescan))
  }

  visibility(model: boolean) {
    const row = this.#db.prepare('SELECT uuid,privacy FROM instance WHERE id=1').get()!
    return String(row.uuid) + (model ? '/' + row.privacy : '')
  }

  checkPlan(plan: Plan) {
    const root = this.root(plan.rootId)
    if (!root || root.needsReauthorization) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录未授权。')
    if (plan.rootRevision !== root.revision) throw changed()
    if (plan.retryBatchId) {
      for (const op of plan.operations) {
        const row = op.retryOfOperationId && this.resolution(op.retryOfOperationId)
        if (!row || row.plan_id !== plan.id || row.state !== 'preview' || row.version !== op.retryVersion) throw this.staleRecovery()
      }
    }
    // Recovery replays explicitly reviewed targets, independent of classification rules.
    if (plan.undoBatchId || plan.retryBatchId) return
    const scope = plan.scope
    const scan = this.scan(plan.scanId)
    if (!scope || !scan || scan.invalidated || !scan.generation) throw changed()
    if (plan.duplicateQuarantine) {
      if (scope.channel !== 'local') throw changed()
      const totalFiles = Number(this.#db.prepare("SELECT count(*) AS n FROM entries WHERE scan_id=? AND kind='file'").get(scan.id)?.n)
      if (totalFiles !== scope.count || scope.scopeDigest !== makeScope(root, scan, false, this.visibility(false), {}, scope.count).scopeDigest) {
        throw changed()
      }
      if (!Array.isArray(plan.quarantineKeeps) || !plan.quarantineKeeps.length) throw changed()
      const lookup = this.#db.prepare("SELECT relative_path FROM entries WHERE scan_id=? AND kind='file' AND file_id=? LIMIT 1")
      const keeps = new Map<string, { fileId: string; members: Set<string> }>()
      for (const keep of plan.quarantineKeeps) {
        if (!keep.groupId || keeps.has(keep.groupId)) throw changed()
        const row = lookup.get(scan.id, keep.fileId)
        if (!row || row.relative_path !== keep.source) throw changed()
        const members = new Set(keep.memberIds)
        if (!members.has(keep.fileId)) throw changed()
        for (const memberId of members) {
          if (!lookup.get(scan.id, memberId)) throw changed()
        }
        keeps.set(keep.groupId, { fileId: keep.fileId, members })
      }
      const seen = new Set<string>()
      for (const op of plan.operations) {
        if (seen.has(op.fileId)) throw changed()
        seen.add(op.fileId)
        const row = lookup.get(scan.id, op.fileId)
        if (!row || row.relative_path !== op.source) throw changed()
        const keep = op.quarantineGroupId ? keeps.get(op.quarantineGroupId) : undefined
        if (!keep || op.fileId === keep.fileId || !keep.members.has(op.fileId)) throw changed()
        if (op.target != null && !op.target.startsWith('_待核对重复/')) throw changed()
      }
      return
    }
    if (rulesRevision(this.rules()) !== plan.ruleVersion) throw new ButlerError('SFB_RULES_STALE', '全局规则已更新，请重新预览。')
    const model = scope.channel === 'model'
    if (model && (!root.shareMetadata || (root.aiPrivacy ?? 2) < 2)) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '模型共享已关闭。')
    const revision = this.visibility(model)
    if (scope.scopeDigest !== makeScope(root, scan, model, revision, scope.filters, scope.count).scopeDigest) throw changed()
    // Re-evaluate on the same snapshot used for approval, including the
    // intersection with additional plan settings. A digest is not authority.
    const extra = filters({ ...plan.options?.filters, extension: plan.options?.extension ?? plan.options?.filters?.extension,
      category: plan.options?.category ?? plan.options?.filters?.category })
    const hidden = model ? this.privateNames(root.path) : undefined
    const { where, args } = this.#predicate(scan.id, scope.filters)
    const checkExtra = Object.keys(extra).length > 0
    const rows = this.#db.prepare(`SELECT file_id,relative_path,identity${checkExtra ? ',data' : ''} FROM entries
      WHERE ${where} ORDER BY relative_path COLLATE BINARY`).iterate(...args)
    let count = 0, index = 0
    for (const row of rows) {
      if (hidden?.(String(row.relative_path), String(row.identity))) continue
      count++
      if (checkExtra && !matchesFilter(decode<FileRecord>(row.data)!, extra)) continue
      const op = plan.operations[index++]
      if (!op || op.fileId !== row.file_id || op.source !== row.relative_path) throw changed()
    }
    if (count !== scope.count || index !== plan.operations.length) throw changed()
  }

  planForBatch(id: string) {
    return decode<Batch>(this.#db.prepare('SELECT data FROM batches WHERE plan_id=?').get(id)?.data)
  }

  replacePlan(plan: Plan, expected: string) {
    this.transaction(() => {
      if (this.planForBatch(plan.id)) throw new ButlerError('SFB_PLAN_USED', '计划已开始执行。')
      if (this.plan(plan.id)?.digest !== expected) throw new ButlerError('SFB_PLAN_MISMATCH', '计划已变化。')
      if (plan.expiresAt <= Date.now()) throw new ButlerError('SFB_PLAN_EXPIRED', '此预览已经过期。')
      this.checkPlan(plan)
      if (plan.digest !== expected) this.#db.prepare('DELETE FROM approvals WHERE plan_id=?').run(plan.id)
      this.#db.prepare('UPDATE plans SET data=?, expires_at=?, digest=?, summary=? WHERE id=?')
        .run(JSON.stringify(plan), plan.expiresAt, plan.digest, planSummary(plan), plan.id)
    })
  }

  discardPlan(id: string, expected: string) {
    return this.transaction(() => {
      if (this.planForBatch(id)) throw new ButlerError('SFB_PLAN_USED', '计划已有执行记录。')
      if (!this.#db.prepare('DELETE FROM plans WHERE id=? AND digest=?').run(id, expected).changes) {
        throw new ButlerError('SFB_PLAN_MISMATCH', '计划不存在或已经更新。')
      }
      this.#db.prepare('DELETE FROM approvals WHERE plan_id=?').run(id)
      this.releaseExpired()
      return { discarded: true }
    })
  }

  addApproval(approval: Approval) {
    this.#db.prepare(`DELETE FROM approvals WHERE expires_at<? AND (batch_id IS NULL OR
      (expires_at<? AND NOT EXISTS (SELECT 1 FROM batches WHERE id=approvals.batch_id AND finished_at IS NULL)))`)
      .run(approval.createdAt, approval.createdAt - 8 * 3_600_000)
    this.#db.prepare('INSERT INTO approvals VALUES (?, ?, ?, NULL, ?)')
      .run(approval.tokenHash, approval.planId, approval.expiresAt, JSON.stringify(approval))
  }

  expireOwner(ownerId: string) {
    this.#db.prepare("DELETE FROM approvals WHERE json_extract(data,'$.ownerId')=?").run(ownerId)
  }

  approval(hash: string) {
    const row = this.#db.prepare('SELECT data, batch_id FROM approvals WHERE token_hash=?').get(hash)
    const data = decode<Approval>(row?.data)
    return data ? { data, batchId: row?.batch_id as string | null } : undefined
  }

  consumeApproval(hash: string, batchId: string) {
    const updated = this.#db.prepare('UPDATE approvals SET batch_id=? WHERE token_hash=? AND batch_id IS NULL').run(batchId, hash)
    if (!updated.changes) throw new ButlerError('SFB_APPROVAL_REQUIRED', '审批不可重复使用。')
  }

  batch(id: string) {
    return decode<Batch>(this.#db.prepare('SELECT data FROM batches WHERE id=?').get(id)?.data)
  }

  beginBatch(batch: Batch, entries: JournalEntry[]) {
    this.#db.prepare('INSERT INTO batches (id, plan_id, root_id, started_at, data) VALUES (?, ?, ?, ?, ?)')
      .run(batch.id, batch.planId, batch.rootId, batch.startedAt, JSON.stringify(batch))
    const stmt = this.#db.prepare('INSERT INTO operation_journal VALUES (?, ?, ?, ?, ?)')
    entries.forEach((entry, index) => {
      const op = entry.operation
      stmt.run(op.id, batch.id, index, entry.state, JSON.stringify(entry))
      if (!op.retryOfOperationId) return
      const update = this.#db.prepare(`UPDATE recovery SET state=?,plan_id=NULL,follow_id=?,follow_batch=?,version=version+1,updated_at=?
        WHERE original_id=? AND state='preview' AND version=? AND plan_id=?`)
        .run(op.selected ? 'running' : 'ready', op.selected ? op.id : null, op.selected ? batch.id : null,
          Date.now(), op.retryOfOperationId, op.retryVersion!, batch.planId)
      if (!update.changes) throw this.staleRecovery()
    })
  }

  activeBatches() {
    return this.#db.prepare('SELECT data FROM batches WHERE finished_at IS NULL ORDER BY started_at')
      .all().map((row) => decode<Batch>(row.data)!)
  }

  saveBatch(batch: Batch) {
    this.#db.prepare('UPDATE batches SET finished_at=?, data=? WHERE id=?')
      .run(batch.finishedAt ?? null, JSON.stringify(batch), batch.id)
  }

  requestBatchCancel(id: string) {
    return this.#db.prepare('UPDATE batches SET cancel_requested=1 WHERE id=? AND finished_at IS NULL').run(id).changes !== 0
  }

  batchCancelled(id: string) {
    return this.#db.prepare('SELECT cancel_requested FROM batches WHERE id=?').get(id)?.cancel_requested !== 0
  }

  journal(batchId: string, offset = 0, limit = -1) {
    return this.#db.prepare('SELECT data FROM operation_journal WHERE batch_id=? ORDER BY ordinal LIMIT ? OFFSET ?')
      .all(batchId, limit, offset).map((row) => decode<JournalEntry>(row.data)!)
  }

  *journalPages(batchId: string) {
    const query = this.#db.prepare(`
      SELECT ordinal, data FROM operation_journal WHERE batch_id=? AND ordinal>? ORDER BY ordinal LIMIT 200
    `)
    let ordinal = -1
    for (;;) {
      const rows = query.all(batchId, ordinal)
      if (!rows.length) return
      ordinal = Number(rows.at(-1)!.ordinal)
      yield rows.map((row) => decode<JournalEntry>(row.data)!)
    }
  }

  journalEntry(id: string) {
    const row = this.#db.prepare('SELECT data, batch_id FROM operation_journal WHERE id=?').get(id)
    const data = decode<JournalEntry>(row?.data)
    return data ? { data, batchId: row?.batch_id as string } : undefined
  }

  saveEntry(entry: JournalEntry) {
    this.#db.prepare('UPDATE operation_journal SET state=?, data=? WHERE id=?')
      .run(entry.state, JSON.stringify(entry), entry.operation.id)
  }

  unresolvedPaths() {
    const rows = this.#db.prepare(`
      SELECT j.data AS entry, json_extract(b.data, '$.rootPath') AS root_path
        FROM operation_journal j JOIN batches b ON j.batch_id=b.id WHERE j.state='needs_recovery'
          AND NOT EXISTS(SELECT 1 FROM recovery r WHERE r.original_id=j.id AND r.state='resolved_manual')
    `).all()
    return new Set(rows.flatMap((row) => {
      const operation = decode<JournalEntry>(row.entry)!.operation
      return [operation.source, operation.target].filter((path): path is string => !!path)
        .map((path) => pathKey(resolve(row.root_path as string, path)))
    }))
  }

  staleRecovery() {
    return new ButlerError('SFB_RECOVERY_STALE', '原操作的处理状态已变化，请重新查看。')
  }

  resolution(id: string) {
    return this.#db.prepare('SELECT state,version,plan_id,follow_batch FROM recovery WHERE original_id=?').get(id)
  }

  releaseExpired() {
    this.#db.prepare(`UPDATE recovery SET state='ready',plan_id=NULL,follow_id=NULL,version=version+1,updated_at=?
      WHERE state='preview' AND follow_batch IS NULL
        AND NOT EXISTS (SELECT 1 FROM batches WHERE plan_id=recovery.plan_id)
        AND NOT EXISTS (SELECT 1 FROM plans WHERE id=recovery.plan_id AND expires_at>?)`).run(Date.now(), Date.now())
  }

  reserveRetry(plan: Plan) {
    for (const op of plan.operations) {
      const updated = this.#db.prepare(`UPDATE recovery SET state='preview',version=version+1,plan_id=?,follow_id=?,updated_at=?
        WHERE original_id=? AND batch_id=? AND version=? AND state='ready'`)
        .run(plan.id, op.id, Date.now(), op.retryOfOperationId!, plan.retryBatchId!, op.retryVersion! - 1)
      if (!updated.changes) throw this.staleRecovery()
    }
  }

  settle(batch: Batch, { operation: op, state, code }: JournalEntry, inspected: boolean) {
    if (!op.selected) return
    const uncertain = state === 'needs_recovery'
    const ready = state === 'skipped' && code === 'SFB_INTERRUPTED'
    const done = state === 'succeeded' || state === 'undone'
    if (op.retryOfOperationId) {
      // An uncertain follow-up owns its own freeze until its actual outcome is known.
      this.#db.prepare(`UPDATE recovery SET state=?,version=version+1,updated_at=?,follow_batch=?,follow_id=?
        WHERE original_id=? AND follow_id=? AND state IN ('running','tracking')`)
        .run(uncertain ? 'tracking' : done ? 'resolved' : 'ready', Date.now(), uncertain ? batch.id : null,
          uncertain ? op.id : null, op.retryOfOperationId, op.id)
      if (!uncertain) {
        this.#db.prepare("DELETE FROM recovery WHERE original_id=? AND state='uncertain'").run(op.id)
        return
      }
    }
    if (!uncertain && !ready && !(inspected && done)) return
    const next = uncertain ? 'uncertain' : ready ? 'ready' : 'resolved'
    this.#db.prepare(`INSERT INTO recovery(original_id,batch_id,state,version,updated_at) VALUES(?,?,?,1,?)
      ON CONFLICT(original_id) DO UPDATE SET state=excluded.state,version=version+1,updated_at=excluded.updated_at
      WHERE recovery.state='uncertain' AND excluded.state!='uncertain'`).run(op.id, batch.id, next, Date.now())
  }

  closeRecovery(id: string, version: number, manual: boolean, evidence: object) {
    const update = this.#db.prepare(`UPDATE recovery SET state=?,version=version+1,updated_at=?,evidence=?
      WHERE original_id=? AND version=? AND state=? AND follow_batch IS NULL AND plan_id IS NULL`)
      .run(manual ? 'resolved_manual' : 'abandoned', Date.now(), JSON.stringify(evidence), id, version, manual ? 'uncertain' : 'ready')
    if (!update.changes) throw this.staleRecovery()
    if (manual) {
      this.#db.prepare(`UPDATE recovery SET state='abandoned',version=version+1,updated_at=?,follow_id=NULL,follow_batch=NULL
        WHERE state='tracking' AND follow_id=?`).run(Date.now(), id)
      const item = this.journalEntry(id)!
      const batch = this.batch(item.batchId)!
      const affected = [item.data.operation.source, item.data.operation.target!].map((path) => pathKey(resolve(batch.rootPath, path)))
      for (const root of this.roots()) {
        if (!affected.some((path) => overlaps(pathKey(root.path), path))) continue
        this.#invalidateRoot(root.id, true)
      }
      this.releaseExpired()
    }
  }

  pendingCount() {
    return Number(this.#db.prepare(`SELECT count(*) AS n FROM recovery
      WHERE state IN ('ready','preview','running','uncertain')`).get()?.n)
  }

  recoveryBatches(offset: number, limit: number, processed = false) {
    this.releaseExpired()
    const states = processed ? "('resolved','resolved_manual','abandoned')" : "('ready','preview','running','uncertain')"
    return this.#db.prepare(`SELECT b.data,count(*) AS items FROM batches b JOIN recovery r ON b.id=r.batch_id
      WHERE b.finished_at IS NOT NULL AND r.state IN ${states}
      GROUP BY b.id ORDER BY b.started_at DESC,b.id LIMIT ? OFFSET ?`)
      .all(limit, offset).map((row) => ({ ...decode<Batch>(row.data)!, items: Number(row.items) }))
  }

  recordPrivateName(rootPath: string, operation: Operation) {
    if (!operation.target) return
    const identity = operation.fingerprint.split(':', 2).join(':')
    if (!operation.contentDerived && !this.privateNames(rootPath)(operation.source, identity)) return
    const save = this.#db.prepare(`INSERT INTO private_names VALUES (?, ?)
      ON CONFLICT(path, identity) DO NOTHING`)
    save.run(pathKey(resolve(rootPath, operation.target)), identity)
    save.run(pathKey(resolve(rootPath, operation.source)), identity)
    if (operation.privateDirectory) save.run(pathKey(resolve(rootPath, operation.privateDirectory)), '')
  }

  privateNames(rootPath: string) {
    const byIdentity = this.#db.prepare('SELECT 1 FROM private_names WHERE identity=? LIMIT 1')
    const byPath = this.#db.prepare('SELECT 1 FROM private_names WHERE path=? LIMIT 1')
    const matchedPaths = new Set<string>()
    const isPrivate = (absolute: string): boolean => {
      if (absolute === '/') return false
      if (matchedPaths.has(absolute)) return true
      const hidden = !!byPath.get(absolute) || isPrivate(dirname(absolute))
      // Cache only positive matches for this request.
      // A file may get a privacy record while async callers are working.
      if (hidden) matchedPaths.add(absolute)
      return hidden
    }
    return (path: string, identity?: string) => {
      return (!!identity && !!byIdentity.get(identity)) || isPrivate(pathKey(resolve(rootPath, path)))
    }
  }

  history(offset: number, limit: number, rootId?: string, model = false, kind?: 'organize' | 'undo') {
    const clauses: string[] = []
    const args: (string | number)[] = []
    if (model) {
      clauses.push(`root_id IN (SELECT id FROM roots WHERE json_extract(data, '$.shareMetadata')=1
          AND coalesce(json_extract(data, '$.aiPrivacy'), 2)>=2)`)
    } else if (rootId) {
      clauses.push('root_id=?')
      args.push(rootId)
    }
    if (!model && kind) {
      clauses.push("json_extract(data, '$.kind')=?")
      args.push(kind)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const sql = `SELECT data FROM batches ${where} ORDER BY started_at DESC, id LIMIT ? OFFSET ?`
    args.push(limit, offset)
    return this.#db.prepare(sql).all(...args).map((row) => decode<Batch>(row.data)!)
  }

  cleanupHistory(before: number) {
    return Number(this.#db.prepare(`
      DELETE FROM batches WHERE finished_at <= ?
        AND id NOT IN (SELECT batch_id FROM recovery WHERE state NOT IN ('resolved','resolved_manual','abandoned'))
        AND id NOT IN (SELECT follow_batch FROM recovery WHERE follow_batch IS NOT NULL)
        AND id NOT IN (SELECT j.batch_id FROM operation_journal j LEFT JOIN recovery r ON j.id=r.original_id
          WHERE j.state='needs_recovery' AND coalesce(r.state,'')!='resolved_manual')
    `).run(before).changes)
  }

  roots() {
    return this.#db.prepare('SELECT data FROM roots ORDER BY canonical_path').all().map((row) => decode<Root>(row.data)!)
  }

  root(id: string) {
    return decode<Root>(this.#db.prepare('SELECT data FROM roots WHERE id=?').get(id)?.data)
  }

  addRoot(root: Root) {
    this.#db.prepare('INSERT INTO roots VALUES (?, ?, ?)').run(root.id, root.path, JSON.stringify(root))
  }

  reauthorizeRoot(root: Root) {
    const update = this.#db.prepare(`UPDATE roots SET data=? WHERE id=? AND json_extract(data, '$.needsReauthorization')=1`)
      .run(JSON.stringify(root), root.id)
    if (!update.changes) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录授权已变化。')
  }

  revoke(id: string) {
    return this.transaction(() => {
      this.#db.prepare("DELETE FROM approvals WHERE json_extract(data,'$.rootId')=?").run(id)
      const revoked = this.#db.prepare('DELETE FROM roots WHERE id=?').run(id).changes !== 0
      this.releaseExpired()
      return revoked
    })
  }

  scan(id: string) {
    const row = this.#db.prepare('SELECT data, heartbeat, cancel_requested FROM scans WHERE id=?').get(id)
    const scan = decode<Scan>(row?.data)
    if (scan?.invalidated) return
    if (scan && (scan.status === 'pending' || scan.status === 'running') &&
        Date.now() - Number(row?.heartbeat) > scanTimeout) {
      scan.status = row?.cancel_requested ? 'cancelled' : 'failed'
      scan.finishedAt = Number(row?.heartbeat)
      scan.warnings.push({ path: '', code: 'SFB_SCAN_INTERRUPTED' })
    }
    return scan
  }

  holdScan(id: string) {
    if (!/^[a-f0-9-]{36}$/u.test(id)) throw changed()
    const fd = this.guard.lock(join(this.path, 'index.lock'), true)
    if (fd === undefined) throw new ButlerError('SFB_BUSY', '索引正在清理。', true)
    return () => closeSync(fd)
  }

  capacity(rootId: string) {
    return this.#db.prepare(`SELECT s.id, s.started_at, s.sealed, s.generation, (${effectiveStatus}) AS status,
        count(e.relative_path) AS entries, coalesce(sum(length(CAST(e.data AS BLOB))),0) AS bytes,
        EXISTS(SELECT 1 FROM plans p WHERE p.scan_id=s.id AND p.expires_at>?) OR
        EXISTS(SELECT 1 FROM batches b WHERE json_extract(b.data,'$.scanId')=s.id AND
          (b.finished_at IS NULL OR EXISTS(SELECT 1 FROM recovery r WHERE r.batch_id=b.id AND
            r.state IN ('running','preview','tracking','uncertain','ready')))) AS referenced
      FROM scans s LEFT JOIN entries e ON s.id=e.scan_id WHERE s.root_id=? GROUP BY s.id ORDER BY s.started_at DESC`)
      .all(Date.now() - scanTimeout, Date.now(), rootId)
  }

  cleanIndex(rootId: string, id: string, generation: string | null) {
    if (!/^[a-f0-9-]{36}$/u.test(id)) throw changed()
    const fd = this.guard.lock(join(this.path, 'index.lock'))
    if (fd === undefined) throw new ButlerError('SFB_BUSY', '查重任务正在使用索引，请稍后清理。', true)
    try {
      return this.transaction(() => {
        if (!this.root(rootId) || this.root(rootId)?.needsReauthorization) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '请先授权目录。')
        this.releaseExpired()
        const row = this.capacity(rootId).find((item) => item.id === id)
        if (!row || row.generation !== generation || row.referenced ||
            !['partial','completed','cancelled','failed'].includes(String(row.status))) throw changed()
        this.#db.prepare('DELETE FROM scans WHERE id=? AND root_id=?').run(id, rootId)
        return { deleted: true }
      })
    } finally { closeSync(fd) }
  }

  requestCancel(id: string) {
    return this.#db.prepare('UPDATE scans SET cancel_requested=1 WHERE id=?').run(id).changes !== 0
  }

  cancelled(id: string) {
    return this.#db.prepare('SELECT cancel_requested FROM scans WHERE id=?').get(id)?.cancel_requested !== 0
  }

  heartbeat(id: string) {
    this.#db.prepare('UPDATE scans SET heartbeat=? WHERE id=?').run(Date.now(), id)
  }

  addScan(scan: Scan) {
    this.#db.prepare('INSERT INTO scans (id, root_id, started_at, heartbeat, data) VALUES (?, ?, ?, ?, ?)')
      .run(scan.id, scan.rootId, scan.startedAt, scan.startedAt, JSON.stringify(scan))
  }

  saveProgress(scan: Scan, batch: FileRecord[]) {
    this.transaction(() => {
      const sealed = scan.status === 'completed' || scan.status === 'partial'
      if (sealed) scan.generation = randomUUID()
      const update = this.#db.prepare(`UPDATE scans SET data=?, heartbeat=?, generation=?, sealed=?
        WHERE id=? AND sealed=0 AND json_extract(data,'$.invalidated') IS NULL`)
        .run(JSON.stringify(scan), Date.now(), scan.generation ?? null, Number(sealed), scan.id)
      if (!update.changes) {
        if (this.scan(scan.id)?.generation) throw changed()
        return
      }
      const insert = this.#db.prepare(`INSERT INTO entries
        (scan_id,relative_path,kind,data,file_id,name_lower,extension,category,size,modified_at,identity)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      for (const record of batch) insert.run(scan.id, record.relativePath, record.kind, JSON.stringify(record), ...scalars(record))
      if (sealed) this.#db.prepare('UPDATE scans SET summary=? WHERE id=?').run(JSON.stringify(this.counts(scan.id)), scan.id)
    })
  }

  counts(id: string): Record<string, number> {
    const cached = decode<Record<string, number>>(this.#db.prepare('SELECT summary FROM scans WHERE id=?').get(id)?.summary)
    if (cached) return cached
    return Object.fromEntries(this.#db.prepare(`SELECT category, count(*) AS n FROM entries
      WHERE scan_id=? AND kind='file' GROUP BY category`).all(id).map((row) => [String(row.category), Number(row.n)]))
  }

  #predicate(id: string, query: Filters) {
    const clauses = ["scan_id=?", "kind='file'"]
    const args: (string | number)[] = [id]
    for (const [key, sql] of Object.entries({ name: 'instr(name_lower,?)>0', extension: 'extension=?',
      category: 'category=?', minSize: 'size>=?', maxSize: 'size<=?', modifiedAfter: 'modified_at>=?', modifiedBefore: 'modified_at<=?' })) {
      const value = query[key as keyof Filters]
      if (value !== undefined) { clauses.push(sql); args.push(value) }
    }
    if (query.directory) {
      clauses.push('relative_path>=? AND relative_path<?')
      args.push(query.directory + '/', query.directory + '0')
    }
    return { where: clauses.join(' AND '), args }
  }

  topExtensions(id: string, limit = 8): Array<{ extension: string; count: number }> {
    return this.#db.prepare(`SELECT extension, count(*) AS n FROM entries
      WHERE scan_id=? AND kind='file' AND extension<>'' GROUP BY extension
      ORDER BY n DESC, extension ASC LIMIT ?`).all(id, limit)
      .map((row) => ({ extension: String(row.extension), count: Number(row.n) }))
  }

  directories(id: string, limit = 200): string[] {
    return this.#db.prepare(`SELECT relative_path FROM entries
      WHERE scan_id=? AND kind='directory' ORDER BY relative_path COLLATE BINARY LIMIT ?`)
      .all(id, limit).map((row) => String(row.relative_path))
  }

  query(id: string, query: Filters, offset: number, limit: number, sort: SearchSort = 'path_asc') {
    const orderBy: Record<SearchSort, string> = {
      path_asc: 'relative_path COLLATE BINARY',
      size_desc: 'size DESC, relative_path COLLATE BINARY',
      size_asc: 'size ASC, relative_path COLLATE BINARY',
      mtime_desc: 'modified_at DESC, relative_path COLLATE BINARY',
      mtime_asc: 'modified_at ASC, relative_path COLLATE BINARY',
    }
    const { where, args } = this.#predicate(id, query)
    const total = Number(this.#db.prepare(`SELECT count(*) AS n FROM entries WHERE ${where}`).get(...args)?.n)
    const files = limit > 0 ? this.#db.prepare(`SELECT data FROM entries WHERE ${where} ORDER BY ${orderBy[sort]} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset).map((row) => decode<FileRecord>(row.data)!) : []
    return { total, files }
  }

  entries(scanId: string, filesOnly = false) {
    const query = filesOnly
      ? "SELECT data FROM entries WHERE scan_id=? AND kind='file' ORDER BY relative_path COLLATE BINARY"
      : 'SELECT data FROM entries WHERE scan_id=? ORDER BY relative_path COLLATE BINARY'
    return this.#db.prepare(query).all(scanId).map((row) => decode<FileRecord>(row.data)!)
  }

  file(scanId: string, id: string) {
    return decode<FileRecord>(this.#db.prepare(`
      SELECT data FROM entries WHERE scan_id=? AND kind='file' AND file_id=? LIMIT 1
    `).get(scanId, id)?.data)
  }

  page(scanId: string, offset: number, limit: number) {
    return this.#db.prepare('SELECT data FROM entries WHERE scan_id=? ORDER BY relative_path COLLATE BINARY LIMIT ? OFFSET ?')
      .all(scanId, limit, offset).map((row) => decode<FileRecord>(row.data)!)
  }

  rules() {
    return decode<Rule[]>(this.#db.prepare('SELECT data FROM rules WHERE id=1').get()?.data) ?? []
  }

  setRules(rules: Rule[], expected?: string) {
    this.transaction(() => {
      const current = this.rules()
      const revision = rulesRevision(current)
      if (expected !== revision && (expected !== undefined || (this.#db.prepare('SELECT 1 FROM rules').get() && rulesRevision(rules) !== revision))) {
        throw new ButlerError('SFB_RULES_STALE', '全局规则已更新，未覆盖其他窗口的修改。')
      }
      this.#db.prepare('INSERT INTO rules VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(JSON.stringify(rules))
    })
  }

  plan(id: string) {
    return decode<Plan>(this.#db.prepare('SELECT data FROM plans WHERE id=?').get(id)?.data)
  }

  planSummary(id: string) {
    return this.#db.prepare('SELECT digest, root_id FROM plans WHERE id=?').get(id)
  }

  plans(rootId: string, limit = 20) {
    return this.#db.prepare('SELECT summary FROM plans WHERE root_id=? AND expires_at>? ORDER BY expires_at DESC LIMIT ?')
      .all(rootId, Date.now(), limit).map((row) => decode<Omit<Plan, 'operations'> & ReturnType<typeof summarizePlan>>(row.summary)!)
  }

  scans(rootId: string, limit = 20) {
    return this.#db.prepare("SELECT id FROM scans s WHERE root_id=? AND json_extract(data,'$.invalidated') IS NULL ORDER BY started_at DESC LIMIT ?")
      .all(rootId, limit).map((row) => this.scan(row.id as string)!)
  }

  latestReadyScan(rootId: string) {
    const row = this.#db.prepare(
      "SELECT id FROM scans WHERE root_id=? AND json_extract(data,'$.invalidated') IS NULL AND json_extract(data,'$.status') IN ('completed','partial') ORDER BY started_at DESC LIMIT 1"
    ).get(rootId)
    return row ? this.scan(row.id as string) : undefined
  }

  addPlan(plan: Plan) {
    this.#db.prepare(`DELETE FROM plans WHERE expires_at<=?
      AND id NOT IN (SELECT plan_id FROM batches WHERE finished_at IS NULL)`).run(plan.createdAt)
    this.#db.prepare('INSERT INTO plans(id,root_id,expires_at,digest,data,scan_id,summary) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(plan.id, plan.rootId, plan.expiresAt, plan.digest, JSON.stringify(plan), plan.scanId, planSummary(plan))
  }

  close() {
    try { this.#db.close() } finally { closeSync(this.#lock) }
  }
}

export const pathKey = (path: string) => path.normalize('NFC').toLowerCase()

export function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

function scalars(file: FileRecord) {
  return [file.id, file.name.toLowerCase(), file.extension, file.classification?.category ?? '其他',
    file.size, file.modifiedAt, file.identity] as const
}

function planSummary({ operations, ...plan }: Plan) {
  return JSON.stringify({ ...plan, ...summarizePlan(operations) })
}

function decode<T>(value: unknown) {
  return typeof value === 'string' ? JSON.parse(value) as T : undefined
}
