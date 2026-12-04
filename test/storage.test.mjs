import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { Guard } from '../dist/guard.js'
import { resolvedPath } from './fixture.mjs'

test('旧版 SQLite 授权和预览迁移为默认只读，并保留内容', async (t) => {
  const work = await mkdtemp(join(resolvedPath, '.sfb-test-migration-'))
  const input = join(work, 'input')
  const stateDir = join(work, 'state')
  await Promise.all([mkdir(input), mkdir(stateDir, { mode: 0o700 })])
  t.after(() => rm(work, { recursive: true, force: true }))
  const dbPath = join(stateDir, 'butler.sqlite3')
  await writeFile(dbPath, '', { mode: 0o600 })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE roots (id TEXT PRIMARY KEY, canonical_path TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    CREATE TABLE scans (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
      started_at INTEGER NOT NULL, heartbeat INTEGER NOT NULL,
      cancel_requested INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
    );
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
    PRAGMA user_version=1;
  `)
  const root = { ...new Guard(stateDir).authorize(input), id: randomUUID(), maxDepth: 6, exclude: [], shareMetadata: false }
  const time = Date.now()
  const scan = { id: randomUUID(), rootId: root.id, status: 'completed', startedAt: time, files: 0, directories: 0, warnings: [] }
  const plan = { id: randomUUID(), rootId: root.id, scanId: scan.id, digest: 'old-digest', expiresAt: time + 60_000, operations: [] }
  db.prepare('INSERT INTO roots VALUES (?, ?, ?)').run(root.id, root.path, JSON.stringify(root))
  db.prepare('INSERT INTO scans VALUES (?, ?, ?, ?, 0, ?)').run(scan.id, root.id, time, time, JSON.stringify(scan))
  db.prepare('INSERT INTO plans VALUES (?, ?, ?, ?)').run(plan.id, scan.id, plan.expiresAt, JSON.stringify(plan))
  db.close()
  const butler = new Butler(settings({ stateDir }))
  try {
    assert.deepEqual(butler.roots(), [root])
    assert.deepEqual(butler.plan(plan.id), plan)
    assert.throws(() => butler.operations.approve(plan.id, plan.digest, 'owner'), { code: 'SFB_READ_ONLY_ROOT' })
    assert.deepEqual(butler.history(), [])
  } finally {
    await butler.close()
  }
})

test('SQLite 损坏时拒绝启动，保持插入的用户文件不变', async (t) => {
  const workspace = await mkdtemp(join(resolvedPath, '.sfb-test-corrupt-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const input = join(workspace, 'fixture.txt')
  await writeFile(input, 'intact')
  const database = join(workspace, 'butler.sqlite3')
  await writeFile(database, 'corrupted SQLite bytes', { mode: 0o600 })
  assert.throws(() => new Butler(settings({ stateDir: workspace })), /database/i)
  assert.equal(await readFile(input, 'utf8'), 'intact')
})
