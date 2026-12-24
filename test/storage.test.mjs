import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { Guard } from '../dist/guard.js'
import { checkBackup, listBackups, restoreBackup } from '../dist/state.js'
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
    const migration = listBackups(stateDir).find((item) => item.kind === 'migration')
    assert.equal(checkBackup(stateDir, migration.name).version, 1)
    assert.ok(butler.roots()[0].revision)
    assert.deepEqual(butler.roots(), [{ ...root, revision: butler.roots()[0].revision }])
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
  assert.throws(() => new Butler(settings({ stateDir: workspace })), { code: 'SFB_STATE_CORRUPT' })
  assert.equal(await readFile(input, 'utf8'), 'intact')
})

test('WAL 一致性备份恢复规则、索引与历史，保留原数据库且撤销旧权限和审批', async (t) => {
  const work = await mkdtemp(join(resolvedPath, '.sfb-test-restore-'))
  const input = join(work, 'files')
  const stateDir = join(work, 'state')
  await mkdir(input)
  t.after(() => rm(work, { recursive: true, force: true }))
  const config = settings({ stateDir })
  const butler = new Butler(config)
  const dbPath = join(stateDir, 'butler.sqlite3')
  const root = butler.authorize(input, 6, [], true, true, 3)
  await writeFile(join(input, 'file.txt'), 'intact')
  const rule = { id: 'documents', name: 'TXT', priority: 3, when: { extensions: ['txt'] }, action: { directory: '文本' } }
  butler.setRules([rule])
  const scan = await butler.waitForScan(butler.startScan(root.id).id)
  const plan = await butler.createPlan(scan.id)
  const writer = new DatabaseSync(dbPath)
  writer.exec("PRAGMA wal_autocheckpoint=0")
  const batchId = randomUUID()
  const batch = { id: batchId, planId: plan.id, rootId: root.id, rootPath: root.path, startedAt: Date.now(),
    finishedAt: Date.now(), status: 'completed', operationCount: 0, successCount: 0, failedCount: 0, skippedCount: 0, recoveryCount: 0 }
  writer.prepare('INSERT INTO batches (id, plan_id, root_id, started_at, finished_at, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(batch.id, plan.id, root.id, batch.startedAt, batch.finishedAt, JSON.stringify(batch))
  writer.prepare('INSERT INTO approvals VALUES (?, ?, ?, NULL, ?)').run('test-hash', plan.id, plan.expiresAt, '{}')
  const previous = new Set(listBackups(stateDir).map((item) => item.name))
  const backup = butler.backup().backups.find((item) => !previous.has(item.name))
  assert.equal(checkBackup(stateDir, backup.name).valid, true)
  assert.equal(butler.verifyBackup(backup.name).valid, true)
  assert.throws(() => restoreBackup(stateDir, backup.name), { code: 'SFB_BUSY' })
  writer.close()
  await butler.close()
  await writeFile(dbPath, 'damaged database bytes')
  assert.throws(() => new Butler(config), { code: 'SFB_STATE_CORRUPT' })
  assert.throws(() => restoreBackup(stateDir, '../butler.sqlite3'), { code: 'SFB_BACKUP_INVALID' })
  assert.deepEqual(restoreBackup(stateDir, backup.name), { restored: true })
  assert.equal(await readFile(dbPath, 'utf8'), 'damaged database bytes')
  assert.equal(await readFile(join(input, 'file.txt'), 'utf8'), 'intact')
  const restored = new Butler(config)
  try {
    assert.equal(restored.database().restored, true)
    assert.equal(restored.roots()[0].allowWrite, false)
    assert.deepEqual(restored.roots(true), [])
    assert.equal(restored.history()[0].id, batch.id)
    assert.equal(restored.rules()[0].id, rule.id)
    assert.throws(() => restored.status(scan.id), { code: 'SFB_ROOT_NOT_AUTHORIZED' })
    restored.reauthorizeRestoredRoot(root.id)
    assert.equal(restored.status(scan.id).files, 1)
    assert.throws(() => restored.plan(plan.id), { code: 'SFB_PLAN_NOT_FOUND' })
    const active = (await readFile(join(stateDir, 'active-database'), 'utf8')).trim()
    const copy = new DatabaseSync(join(stateDir, active, 'butler.sqlite3'), { readOnly: true })
    assert.equal(copy.prepare('SELECT count(*) AS count FROM approvals').get().count, 0)
    copy.close()
    for (let index = 0; index < 7; index++) restored.backup()
    assert.ok(restored.database().backups.some((item) => item.name === backup.name))
    assert.equal(restored.database().backups.length, previous.size + 1 + 5)
  } finally {
    await restored.close()
  }
})

test('升级锁争用返回暂忙，不触发损坏恢复', async (t) => {
  const stateDir = await mkdtemp(join(resolvedPath, '.sfb-test-lock-'))
  const { closeSync } = await import('node:fs')
  const lock = new Guard(stateDir).lock(join(stateDir, 'migration.lock'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  try {
    assert.throws(() => new Butler(settings({ stateDir })), { code: 'SFB_BUSY', retryable: true })
    assert.deepEqual(listBackups(stateDir), [])
  } finally { closeSync(lock) }
  await new Butler(settings({ stateDir })).close()
})

test('v4 索引按字面、目录段和时间筛选，不允许追加或清理在用索引', async (t) => {
  const dir = await mkdtemp(join(resolvedPath, '.sfb-test-index-'))
  const stateDir = join(dir, 'state')
  const input = join(dir, 'input')
  const { Store } = await import('../dist/store.js')
  await mkdir(input)
  const butler = new Butler(settings({ stateDir }))
  const store = new Store(stateDir, new Guard(stateDir))
  t.after(async () => { store.close(); await butler.close(); await rm(dir, { recursive: true, force: true }) })
  const root = butler.authorize(input)
  for (const name of ['文档','文档2']) {
    await mkdir(join(input, name))
    await writeFile(join(input, name, 'Ab%_.txt'), 'abc')
  }
  await writeFile(join(input, 'big.pdf'), Buffer.alloc(1024))
  await writeFile(join(input, 'small.pdf'), 'a')
  const scan = await butler.waitForScan(butler.startScan(root.id).id)
  const filter = { name: 'B%_', directory: '文档', minSize: 3, maxSize: 3 }
  const { files } = butler.search(scan.id, filter)
  assert.equal(files.length, 1)
  const time = files[0].modifiedAt
  assert.equal(butler.search(scan.id, { ...filter, modifiedAfter: time, modifiedBefore: time, offset: 40 }).total, 1)
  assert.equal(butler.search(scan.id, { ...filter, modifiedBefore: time - 1 }).total, 0)
  const byPath = butler.search(scan.id, {})
  const bySizeDesc = butler.search(scan.id, { sort: 'size_desc' })
  const bySizeAsc = butler.search(scan.id, { sort: 'size_asc' })
  assert.equal(bySizeDesc.files[0].name, 'big.pdf')
  assert.equal(bySizeAsc.files[0].name, 'small.pdf')
  assert.equal(bySizeDesc.scope.scopeDigest, byPath.scope.scopeDigest)
  assert.equal(bySizeAsc.scope.scopeDigest, byPath.scope.scopeDigest)
  const facets = butler.searchFacets(scan.id)
  assert.deepEqual(facets.directories, ['文档', '文档2'])
  assert.equal(facets.topExtensions[0].count, 2)
  const generation = scan.generation
  assert.throws(() => store.saveProgress({ ...scan }, []), { code: 'SFB_SCOPE_CHANGED' })
  const plan = await butler.createPlan(scan.id)
  const clean = () => butler.cleanIndex(root.id, scan.id, generation)
  assert.throws(clean, { code: 'SFB_SCOPE_CHANGED' })
  butler.operations.discard(plan.id, plan.digest)
  const unlock = store.holdScan(scan.id)
  try { assert.throws(clean, { code: 'SFB_BUSY' }) } finally { unlock() }
  assert.equal(clean().deleted, true)
  assert.equal(await readFile(join(input, '文档', 'Ab%_.txt'), 'utf8'), 'abc')
})

test('两个独立进程争用同一旧库只生成一份迁移备份', async (t) => {
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const dir = await mkdtemp(join(resolvedPath, '.sfb-test-upgrade-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await new Butler(settings({ stateDir: dir })).close()
  const db = new DatabaseSync(join(dir, 'butler.sqlite3'))
  db.exec(`DROP TABLE recovery; DROP TABLE instance;
    DROP TRIGGER track_privacy; DROP TRIGGER update_privacy; DROP TRIGGER remove_privacy;
    DROP INDEX entries_by_path; DROP INDEX entries_by_type; DROP INDEX entries_by_category; DROP INDEX entries_by_time;
    DROP INDEX entries_by_id; DROP INDEX plans_by_scan;
    ALTER TABLE plans DROP COLUMN scan_id; ALTER TABLE plans DROP COLUMN summary;
    ALTER TABLE scans DROP COLUMN generation; ALTER TABLE scans DROP COLUMN sealed; ALTER TABLE scans DROP COLUMN summary;
    ${['file_id','name_lower','extension','category','size','modified_at','identity'].map((name) => 'ALTER TABLE entries DROP COLUMN ' + name + ';').join(' ')}
    PRAGMA user_version=3;`)
  db.close()
  const { closeSync } = await import('node:fs')
  const lock = new Guard(dir).lock(join(dir, 'backup.lock'))
  try {
    assert.throws(() => new Butler(settings({ stateDir: dir })), { code: 'SFB_BUSY' })
    const old = new DatabaseSync(join(dir, 'butler.sqlite3'), { readOnly: true })
    assert.equal(old.prepare('PRAGMA user_version').get().user_version, 3)
    old.close()
  } finally { closeSync(lock) }
  const start = async () => {
    const child = spawn(process.execPath, ['dist/cli.js', 'roots', '--state-dir', dir], { cwd: resolvedPath })
    let errors = ''
    child.stderr.on('data', (chunk) => { errors += chunk })
    const [status] = await once(child, 'close')
    assert.equal(status, 0, errors)
  }
  await Promise.all([start(), start()])
  const migrations = listBackups(dir).filter((item) => item.kind === 'migration')
  assert.equal(migrations.length, 1)
  assert.equal(checkBackup(dir, migrations[0].name).version, 3)
})
