import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ButlerError } from './types.js'
import type { FileRecord, Plan, Root, Rule, Scan } from './types.js'

const VERSION = 1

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
      if (version !== 0 && version !== VERSION) {
        throw new ButlerError('SFB_STATE_VERSION', 'SQLite 数据版本不受支持。')
      }
      if (this.#db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
        throw new ButlerError('SFB_STATE_CORRUPT', 'SQLite 完整性检查失败。')
      }
      if (version === 0) this.#migrate()
      this.#db.exec('COMMIT')
      this.#db.exec('PRAGMA journal_mode=WAL;')
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #migrate() {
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
      PRAGMA user_version=${VERSION};
    `)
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
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const update = this.#db.prepare('UPDATE scans SET data=?, heartbeat=? WHERE id=?').run(JSON.stringify(scan), Date.now(), scan.id)
      if (update.changes) {
        const insert = this.#db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)')
        for (const record of batch) insert.run(scan.id, record.relativePath, record.kind, JSON.stringify(record))
      }
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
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

  addPlan(plan: Plan) {
    this.#db.prepare('DELETE FROM plans WHERE expires_at<=?').run(plan.createdAt)
    this.#db.prepare('INSERT INTO plans VALUES (?, ?, ?, ?)').run(plan.id, plan.scanId, plan.expiresAt, JSON.stringify(plan))
  }

  close() {
    this.#db.close()
  }
}

function decode<T>(value: unknown) {
  return typeof value === 'string' ? JSON.parse(value) as T : undefined
}
