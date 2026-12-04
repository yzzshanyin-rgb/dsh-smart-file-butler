import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ButlerError } from './types.js'
import type { Approval, Batch, FileRecord, JournalEntry, Plan, Root, Rule, Scan } from './types.js'

const VERSION = 2

function privatePath(path: string, directory: boolean) {
  const stat = lstatSync(path)
  if ((directory ? !stat.isDirectory() : !stat.isFile()) ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) {
    throw new ButlerError('SFB_STATE_UNSAFE', '状态目录及 SQLite 文件必须归当前用户所有且仅当前用户可访问。')
  }
}

function initDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  privatePath(path, true)
  return realpathSync(path)
}

export class Store {
  readonly path: string
  readonly #db: DatabaseSync

  constructor(directory: string) {
    this.path = initDirectory(directory)
    const file = join(this.path, 'butler.sqlite3')
    try {
      // Create with restrictive permissions independent of the caller's umask.
      closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    privatePath(file, false)
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try {
        privatePath(file + suffix, false)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    this.#db = new DatabaseSync(file)
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;')
      this.#db.exec('BEGIN IMMEDIATE')
      const version = this.#db.prepare('PRAGMA user_version').get()?.user_version
      if (version !== 0 && version !== 1 && version !== VERSION) {
        throw new ButlerError('SFB_STATE_VERSION', 'SQLite 数据版本不受支持。')
      }
      if (this.#db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
        throw new ButlerError('SFB_STATE_CORRUPT', 'SQLite 完整性检查失败。')
      }
      if (version === 0) this.#createIndexSchema()
      if (version !== VERSION) this.#createJournalSchema()
      this.#db.exec('COMMIT')
      this.#db.exec('PRAGMA journal_mode=WAL;')
    } catch (error) {
      this.#db.close()
      throw error
    }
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
      PRAGMA user_version=${VERSION};
    `)
  }

  transaction<T>(work: () => T) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  updateRoot(root: Root) {
    this.transaction(() => {
      if (!this.#db.prepare('UPDATE roots SET data=? WHERE id=?').run(JSON.stringify(root), root.id).changes) {
        throw new ButlerError('SFB_ROOT_NOT_AUTHORIZED', '目录未授权。')
      }
      this.#db.prepare('DELETE FROM plans WHERE root_id=?').run(root.id)
      this.#db.prepare('DELETE FROM scans WHERE root_id=?').run(root.id)
    })
  }

  planForBatch(id: string) {
    return decode<Batch>(this.#db.prepare('SELECT data FROM batches WHERE plan_id=?').get(id)?.data)
  }

  replacePlan(plan: Plan, expected: string) {
    this.transaction(() => {
      if (this.planForBatch(plan.id)) throw new ButlerError('SFB_PLAN_USED', '计划已开始执行。')
      if (this.plan(plan.id)?.digest !== expected) throw new ButlerError('SFB_PLAN_MISMATCH', '计划已变化。')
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

  journalEntry(id: string) {
    const row = this.#db.prepare('SELECT data, batch_id FROM operation_journal WHERE id=?').get(id)
    const data = decode<JournalEntry>(row?.data)
    return data ? { data, batchId: row?.batch_id as string } : undefined
  }

  saveEntry(entry: JournalEntry) {
    this.#db.prepare('UPDATE operation_journal SET state=?, data=? WHERE id=?')
      .run(entry.state, JSON.stringify(entry), entry.operation.id)
  }

  unresolvedPaths(rootId: string) {
    const rows = this.#db.prepare(`
      SELECT j.data FROM operation_journal j JOIN batches b ON j.batch_id=b.id
        WHERE j.state='needs_recovery' AND b.root_id=?
    `).all(rootId)
    return new Set(rows.flatMap((row) => {
      const operation = decode<JournalEntry>(row.data)!.operation
      return [operation.source, operation.target ?? ''].map((path) => path.normalize('NFC').toLowerCase())
    }))
  }

  history(offset: number, limit: number, rootId?: string, model = false) {
    const where = model
      ? `WHERE root_id IN (SELECT id FROM roots WHERE json_extract(data, '$.shareMetadata')=1)`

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

  revoke(id: string) {
    return this.#db.prepare('DELETE FROM roots WHERE id=?').run(id).changes !== 0
  }

  scan(id: string) {
    const row = this.#db.prepare('SELECT data, heartbeat, cancel_requested FROM scans WHERE id=?').get(id)
    const scan = decode<Scan>(row?.data)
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
      const update = this.#db.prepare('UPDATE scans SET data=?, heartbeat=? WHERE id=?').run(JSON.stringify(scan), Date.now(), scan.id)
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

  page(scanId: string, offset: number, limit: number) {
    return this.#db.prepare('SELECT data FROM entries WHERE scan_id=? ORDER BY relative_path COLLATE BINARY LIMIT ? OFFSET ?')
      .all(scanId, limit, offset).map((row) => decode<FileRecord>(row.data)!)
  }

  rules() {
    return decode<Rule[]>(this.#db.prepare('SELECT data FROM rules WHERE id=1').get()?.data) ?? []
  }

  setRules(rules: Rule[]) {
    this.#db.prepare('INSERT INTO rules VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(JSON.stringify(rules))
  }

  plan(id: string) {
    return decode<Plan>(this.#db.prepare('SELECT data FROM plans WHERE id=?').get(id)?.data)
  }

  planSummary(id: string) {
    return this.#db.prepare('SELECT expires_at, digest, root_id FROM plans WHERE id=?').get(id)
  }

  plans(rootId: string, limit = 20) {
    return this.#db.prepare('SELECT data FROM plans WHERE root_id=? AND expires_at>? ORDER BY expires_at DESC LIMIT ?')
      .all(rootId, Date.now(), limit).map((row) => decode<Plan>(row.data)!)
  }

  scans(rootId: string, limit = 20) {
    return this.#db.prepare('SELECT id FROM scans WHERE root_id=? ORDER BY started_at DESC LIMIT ?')
      .all(rootId, limit).map((row) => this.scan(row.id as string)!)
  }

  addPlan(plan: Plan) {
    this.#db.prepare('DELETE FROM plans WHERE expires_at<=?').run(plan.createdAt)
    this.#db.prepare('INSERT INTO plans VALUES (?, ?, ?, ?, ?)')
      .run(plan.id, plan.rootId, plan.expiresAt, plan.digest, JSON.stringify(plan))
  }

  close() {
    this.#db.close()
  }
}

function decode<T>(value: unknown) {
  return typeof value === 'string' ? JSON.parse(value) as T : undefined
}
