import { randomUUID } from 'node:crypto'
import { changed, digest, makeScope, rulesRevision } from './scope.js'
import { closeSync, constants, openSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Guard } from './guard.js'
import { createBackup, listBackups, privatePath, schemaVersion, stateDatabase, stateFailure } from './state.js'
import { ButlerError } from './types.js'
import type { Approval, Batch, FileRecord, JournalEntry, Operation, Plan, Root, Rule, Scan } from './types.js'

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
          if (version) this.#backup('migration')
          this.transaction(() => {
            const current = this.#version()
            if (current === 0) this.#createIndexSchema()
            if (current < 2) this.#createJournalSchema()
            if (current < 3) this.#createPrivacySchema()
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
      PRAGMA user_version=${schemaVersion};
    `)
    for (const row of this.#db.prepare(`
      SELECT j.data AS entry, b.data AS batch FROM operation_journal j JOIN batches b ON j.batch_id=b.id
      WHERE json_extract(j.data, '$.operation.contentDerived')=1 AND json_extract(j.data, '$.startedAt') IS NOT NULL
    `).iterate()) {
      const operation = decode<JournalEntry>(row.entry)!.operation
      this.recordPrivateName(decode<Batch>(row.batch)!.rootPath, operation)
    }
  }

  transaction<T>(work: () => T) {
    this.#db.exec('BEGIN IMMEDIATE')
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
      SELECT count(*) AS scans, sum(CASE WHEN json_extract(data,'$.status') IN ('pending','running') THEN 1 ELSE 0 END) AS running
      FROM scans WHERE root_id=? AND json_extract(data,'$.invalidated') IS NULL
    `).get(id)!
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
      this.#db.prepare('DELETE FROM approvals WHERE plan_id IN (SELECT id FROM plans WHERE root_id=?)').run(id)
      this.#db.prepare('DELETE FROM plans WHERE root_id=? AND id NOT IN (SELECT plan_id FROM batches WHERE finished_at IS NULL)').run(id)
      this.#db.prepare(`UPDATE scans SET cancel_requested=1, data=json_set(data,'$.invalidated',json('true'))
        WHERE root_id=? AND (? OR json_extract(data,'$.status') IN ('pending','running'))`).run(id, Number(rescan))
      return { root, changed: true }
    })
  }

  visibility(model: boolean) {
    return model ? digest(this.#db.prepare('SELECT path,identity FROM private_names ORDER BY path,identity').all()) : 'local'
  }

  checkPlan(plan: Plan) {
    const root = this.root(plan.rootId)
    if (!root || root.needsReauthorization) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录未授权。')
    if (plan.rootRevision !== root.revision) throw changed()
    if (plan.undoBatchId) return
    if (rulesRevision(this.rules()) !== plan.ruleVersion) throw new ButlerError('SFB_RULES_STALE', '全局规则已更新，请重新预览。')
    if (plan.retryBatchId) return
    const scope = plan.scope
    const scan = this.scan(plan.scanId)
    if (!scope || !scan || scan.invalidated || !scan.generation) throw changed()
    const model = scope.channel === 'model'
    if (model && (!root.shareMetadata || (root.aiPrivacy ?? 2) < 2)) throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '模型共享已关闭。')
    if (scope.scopeDigest !== makeScope(root, scan, model, this.visibility(model), scope.filters, scope.count).scopeDigest) throw changed()
  }

  planForBatch(id: string) {
    return decode<Batch>(this.#db.prepare('SELECT data FROM batches WHERE plan_id=?').get(id)?.data)
  }

  replacePlan(plan: Plan, expected: string) {
    this.transaction(() => {
      if (this.planForBatch(plan.id)) throw new ButlerError('SFB_PLAN_USED', '计划已开始执行。')
      if (this.plan(plan.id)?.digest !== expected) throw new ButlerError('SFB_PLAN_MISMATCH', '计划已变化。')
      this.checkPlan(plan)
      if (plan.digest !== expected) this.#db.prepare('DELETE FROM approvals WHERE plan_id=?').run(plan.id)
      this.#db.prepare('UPDATE plans SET data=?, expires_at=?, digest=? WHERE id=?')
        .run(JSON.stringify(plan), plan.expiresAt, plan.digest, plan.id)
    })
  }

  discardPlan(id: string, expected: string) {
    return this.transaction(() => {
      if (this.planForBatch(id)) throw new ButlerError('SFB_PLAN_USED', '计划已有执行记录。')
      if (!this.#db.prepare('DELETE FROM plans WHERE id=? AND digest=?').run(id, expected).changes) {
        throw new ButlerError('SFB_PLAN_MISMATCH', '计划不存在或已经更新。')
      }
      this.#db.prepare('DELETE FROM approvals WHERE plan_id=?').run(id)
      return { discarded: true }
    })
  }

  addApproval(approval: Approval) {
    this.#db.prepare('DELETE FROM approvals WHERE expires_at<?').run(approval.createdAt)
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
    entries.forEach((entry, index) => stmt.run(entry.operation.id, batch.id, index, entry.state, JSON.stringify(entry)))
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
    `).all()
    return new Set(rows.flatMap((row) => {
      const operation = decode<JournalEntry>(row.entry)!.operation
      return [operation.source, operation.target].filter((path): path is string => !!path)
        .map((path) => pathKey(resolve(row.root_path as string, path)))
    }))
  }

  recoveryBatches(offset: number, limit: number) {
    return this.#db.prepare(`
      SELECT b.data FROM batches b WHERE b.finished_at IS NOT NULL AND (
        json_extract(b.data, '$.interrupted')=1 OR EXISTS (
          SELECT 1 FROM operation_journal j WHERE j.batch_id=b.id AND
            (j.state='needs_recovery' OR json_extract(j.data, '$.code')='SFB_INTERRUPTED')
        )
      ) ORDER BY b.started_at DESC, b.id LIMIT ? OFFSET ?
    `).all(limit, offset).map((row) => decode<Batch>(row.data)!)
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

  history(offset: number, limit: number, rootId?: string, model = false) {
    const where = model
      ? `WHERE root_id IN (SELECT id FROM roots WHERE json_extract(data, '$.shareMetadata')=1
          AND coalesce(json_extract(data, '$.aiPrivacy'), 2)>=2)`

      : rootId ? 'WHERE root_id=?' : ''
    const select = 'SELECT data FROM batches'
    const sql = `${select} ${where} ORDER BY started_at DESC, id LIMIT ? OFFSET ?`
    const args = rootId && !model ? [rootId, limit, offset] : [limit, offset]
    return this.#db.prepare(sql).all(...args).map((row) => decode<Batch>(row.data)!)
  }

  cleanupHistory(before: number) {
    return Number(this.#db.prepare(`
      DELETE FROM batches WHERE finished_at <= ?
        AND id NOT IN (SELECT batch_id FROM operation_journal WHERE state='needs_recovery')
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
    return this.#db.prepare('DELETE FROM roots WHERE id=?').run(id).changes !== 0
  }

  scan(id: string) {
    const row = this.#db.prepare('SELECT data, heartbeat, cancel_requested FROM scans WHERE id=?').get(id)
    const scan = decode<Scan>(row?.data)
    if (scan?.invalidated) return
    if (scan && (scan.status === 'pending' || scan.status === 'running') &&
        Date.now() - Number(row?.heartbeat) > 120_000) {
      scan.status = row?.cancel_requested ? 'cancelled' : 'failed'
      scan.finishedAt = Number(row?.heartbeat)
      scan.warnings.push({ path: '', code: 'SFB_SCAN_INTERRUPTED' })
    }
    return scan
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
      if (scan.status === 'completed' || scan.status === 'partial') scan.generation = randomUUID()
      const update = this.#db.prepare("UPDATE scans SET data=?, heartbeat=? WHERE id=? AND json_extract(data,'$.generation') IS NULL AND json_extract(data,'$.invalidated') IS NULL").run(JSON.stringify(scan), Date.now(), scan.id)
      if (!update.changes && this.scan(scan.id)?.generation) throw changed()
      if (update.changes) {
        const insert = this.#db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)')
        for (const record of batch) insert.run(scan.id, record.relativePath, record.kind, JSON.stringify(record))
      }
    })
  }

  entries(scanId: string, filesOnly = false) {
    const query = filesOnly
      ? "SELECT data FROM entries WHERE scan_id=? AND kind='file' ORDER BY relative_path COLLATE BINARY"
      : 'SELECT data FROM entries WHERE scan_id=? ORDER BY relative_path COLLATE BINARY'
    return this.#db.prepare(query).all(scanId).map((row) => decode<FileRecord>(row.data)!)
  }

  file(scanId: string, id: string) {
    return decode<FileRecord>(this.#db.prepare(`
      SELECT data FROM entries WHERE scan_id=? AND kind='file' AND json_extract(data, '$.id')=? LIMIT 1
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
    return this.#db.prepare('SELECT data FROM plans WHERE root_id=? AND expires_at>? ORDER BY expires_at DESC LIMIT ?')
      .all(rootId, Date.now(), limit).map((row) => decode<Plan>(row.data)!)
  }

  scans(rootId: string, limit = 20) {
    return this.#db.prepare("SELECT id FROM scans WHERE root_id=? AND json_extract(data,'$.invalidated') IS NULL ORDER BY started_at DESC LIMIT ?")
      .all(rootId, limit).map((row) => this.scan(row.id as string)!)
  }

  addPlan(plan: Plan) {
    this.#db.prepare(`DELETE FROM plans WHERE expires_at<=?
      AND id NOT IN (SELECT plan_id FROM batches WHERE finished_at IS NULL)`).run(plan.createdAt)
    this.#db.prepare('INSERT INTO plans VALUES (?, ?, ?, ?, ?)')
      .run(plan.id, plan.rootId, plan.expiresAt, plan.digest, JSON.stringify(plan))
  }

  close() {
    try { this.#db.close() } finally { closeSync(this.#lock) }
  }
}

export const pathKey = (path: string) => path.normalize('NFC').toLowerCase()

export function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

function decode<T>(value: unknown) {
  return typeof value === 'string' ? JSON.parse(value) as T : undefined
}
