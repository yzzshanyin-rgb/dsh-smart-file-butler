import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { canMove, Guard } from '../dist/guard.js'
import { Store } from '../dist/store.js'
import { sealPlan } from '../dist/plans.js'
import { resolvedPath } from './fixture.mjs'

const moveOptions = { skip: process.env.SFB_TEST_WRITES !== '1' || !canMove() }
const subject = 'owner-1'

async function fixture(t, allowWrite = true) {
  const work = await mkdtemp(join(resolvedPath, '.sfb-test-batch-'))
  const rootPath = join(work, 'input')
  const outside = join(work, 'outside')
  await Promise.all([mkdir(rootPath), mkdir(outside)])
  const config = settings({ stateDir: join(work, 'state') })
  const butler = new Butler(config)
  t.after(async () => {
    await butler.close()
    await rm(work, { recursive: true, force: true })
  })
  const root = butler.authorize(rootPath, 6, [], true, allowWrite)
  return { butler, config, root, rootPath, outside }
}

async function planned(butler, root, options) {
  const job = butler.startScan(root.id)
  const scan = await butler.waitForScan(job.id)
  assert.equal(scan.status, 'completed')
  return butler.createPlan(job.id, options)
}

function submit(butler, plan) {
  const { token } = butler.operations.approve(plan.id, plan.digest, subject)
  return butler.operations.start(plan.id, plan.digest, token, subject)
}

test('目录授权缺省只读，伪造审批和其他主体均无法提交', async (t) => {
  const { butler, root, rootPath } = await fixture(t, false)
  await writeFile(join(rootPath, '源.txt'), 'unchanged')
  const plan = await planned(butler, root)
  assert.throws(() => butler.operations.approve(plan.id, plan.digest, subject), { code: 'SFB_READ_ONLY_ROOT' })
  assert.throws(() => butler.operations.start(plan.id, plan.digest, '0'.repeat(43), subject), { code: 'SFB_APPROVAL_REQUIRED' })
  assert.equal(await readFile(join(rootPath, '源.txt'), 'utf8'), 'unchanged')
})

test('目录能力检查在审批前识别无写权限的目录', moveOptions, async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  await writeFile(join(rootPath, 'file.txt'), 'intact')
  const plan = await planned(butler, root)
  const writable = butler.rootCapability(root.id)
  assert.equal(writable.canExecute, true, JSON.stringify(writable))
  assert.equal(writable.sandbox, true)
  await chmod(rootPath, 0o500)
  try {
    const restricted = butler.rootCapability(root.id)
    assert.equal(restricted.canPreview, true)
    assert.equal(restricted.canExecute, false)
    assert.throws(() => butler.operations.approve(plan.id, plan.digest, subject), { code: 'SFB_PERMISSION_DENIED' })
  } finally {
    await chmod(rootPath, 0o700)
  }
})

test('已启动的批次跨过审批和预览期限仍完成，新增预览不会清理正在执行的计划', moveOptions, async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await Promise.all(['a.txt', 'b.txt'].map((name) => writeFile(join(rootPath, name), name)))
  const plan = await planned(butler, root)
  const { token } = butler.operations.approve(plan.id, plan.digest, subject)
  const batch = butler.operations.start(plan.id, plan.digest, token, subject)
  const clock = t.mock.method(Date, 'now', () => plan.expiresAt + 1000)
  try {
    const store = new Store(config.stateDir, new Guard(config.stateDir))
    try {
      const { digest: _digest, ...old } = plan
      store.addPlan(sealPlan({ ...old, id: randomUUID(), createdAt: Date.now(), expiresAt: Date.now() + 1000 }))
    } finally {
      store.close()
    }
    assert.throws(() => butler.plan(plan.id), { code: 'SFB_PLAN_EXPIRED' })
    const finished = await butler.operations.wait(batch.id)
    await writeFile(join(rootPath, 'new.txt'), 'new')
    const other = await planned(butler, root)
    butler.operations.approve(other.id, other.digest, subject)
    const receipt = () => butler.operations.receipt(plan.id, plan.digest, token, subject)
    assert.equal(receipt().id, batch.id)
    butler.updateRoot(root.id, { expectedRevision: root.revision, allowWrite: false })
    assert.equal(receipt().id, batch.id)
    assert.throws(() => butler.operations.receipt(plan.id, 'wrong', token, subject), { code: 'SFB_PLAN_MISMATCH' })
    assert.throws(() => butler.operations.receipt(plan.id, plan.digest, token, 'other'), { code: 'SFB_APPROVAL_REQUIRED' })
    butler.revoke(root.id)
    assert.throws(receipt, { code: 'SFB_APPROVAL_REQUIRED' })
    assert.equal(finished.successCount, 2)
    assert.equal(finished.status, 'completed')
  } finally {
    clock.mock.restore()
  }
})

test('执行中撤回目录写权限会停止余下文件', moveOptions, async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  await Promise.all(['a.txt', 'b.txt'].map((name) => writeFile(join(rootPath, name), name)))
  const plan = await planned(butler, root)
  const move = Guard.prototype.move
  t.mock.method(Guard.prototype, 'move', function (...args) {
    const result = move.apply(this, args)
    setImmediate(() => butler.updateRoot(root.id, { expectedRevision: root.revision, maxDepth: 6, exclude: [], allowWrite: false, shareMetadata: false }))
    return result
  })
  const done = await butler.operations.wait(submit(butler, plan).id)
  assert.equal(done.status, 'cancelled')
  assert.equal(done.successCount, 1)
  assert.equal(await readFile(join(rootPath, 'b.txt'), 'utf8'), 'b.txt')
})

test('人工审批绑定主体和内容，改动需要重审，重复提交仅返回原批次', moveOptions, async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await writeFile(join(rootPath, '源.txt'), 'content')
  const plan = await planned(butler, root)
  const first = butler.operations.approve(plan.id, plan.digest, subject)
  assert.throws(() => butler.operations.start(plan.id, plan.digest, first.token, 'owner-2'), { code: 'SFB_APPROVAL_REQUIRED' })
  const edited = butler.operations.edit(plan.id, plan.digest, [{ id: plan.operations[0].id, selected: true, target: '资料/目标.txt' }])
  assert.notEqual(plan.digest, edited.digest)
  assert.throws(() => butler.operations.start(plan.id, plan.digest, first.token, subject), { code: 'SFB_APPROVAL_REQUIRED' })
  const next = butler.operations.approve(edited.id, edited.digest, subject)
  const batch = butler.operations.start(edited.id, edited.digest, next.token, subject)
  assert.equal(butler.operations.start(edited.id, edited.digest, next.token, subject).id, batch.id)
  const done = await butler.operations.wait(batch.id)
  assert.equal(done.status, 'completed', JSON.stringify(butler.batch(batch.id)))
  assert.equal(done.successCount, 1)
  assert.equal(await readFile(join(rootPath, '资料', '目标.txt'), 'utf8'), 'content')
  await assert.rejects(readFile(join(rootPath, '源.txt')), { code: 'ENOENT' })
  const dbPath = join(config.stateDir, 'butler.sqlite3')
  assert.ok(!(await readFile(dbPath)).includes(next.token))
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const stored = db.prepare('SELECT token_hash, batch_id FROM approvals WHERE batch_id=?').get(batch.id)
  db.close()
  assert.equal(stored.token_hash, createHash('sha256').update(next.token).digest('hex'))
})

test('真正执行、重启保留历史、撤销以及撤销重放防护', moveOptions, async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await writeFile(join(rootPath, '原文件.txt'), 'content')
  const plan = await planned(butler, root)
  const batch = submit(butler, plan)
  assert.equal((await butler.operations.wait(batch.id)).status, 'completed')
  assert.throws(() => submit(butler, plan), { code: 'SFB_PLAN_USED' })
  await butler.close()
  const restarted = new Butler(config)
  t.after(() => restarted.close())
  assert.equal(restarted.history()[0].id, batch.id)
  const undo = restarted.undoPreview(batch.id)
  assert.equal(undo.operationCount, 1)
  assert.throws(() => restarted.operations.edit(undo.id, undo.digest, [{
    id: undo.operations[0].id, selected: true, target: '另外.txt',
  }]), { code: 'SFB_UNDO_CONFLICT' })
  const inverse = submit(restarted, undo)
  assert.equal((await restarted.operations.wait(inverse.id)).status, 'completed')
  assert.equal(await readFile(join(rootPath, '原文件.txt'), 'utf8'), 'content')
  assert.equal(restarted.batch(batch.id).entries[0].state, 'undone')
  assert.equal(restarted.undoPreview(batch.id).operationCount, 0)
})

test('执行时拒绝覆盖预览后出现的目标及已变化的源，独立文件仍完成', moveOptions, async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  await Promise.all(['a.txt', 'b.txt', 'c.txt'].map((name) => writeFile(join(rootPath, name), name)))
  await mkdir(join(rootPath, '文档'))
  const plan = await planned(butler, root)
  await writeFile(join(rootPath, '文档/a.txt'), '占用')
  await writeFile(join(rootPath, 'b.txt'), '改动')
  const batch = submit(butler, plan)
  await butler.operations.wait(batch.id)
  const report = butler.batch(batch.id)
  assert.equal(report.status, 'partial')
  assert.deepEqual(report.entries.map((entry) => entry.code), ['SFB_TARGET_EXISTS', 'SFB_FILE_CHANGED', undefined])
  assert.equal(await readFile(join(rootPath, '文档/a.txt'), 'utf8'), '占用')
  assert.equal(await readFile(join(rootPath, '文档/c.txt'), 'utf8'), 'c.txt')
  await writeFile(join(rootPath, 'c.txt'), '占用原位置')
  assert.equal(butler.undoPreview(batch.id).operations[0].conflict, 'SFB_TARGET_EXISTS')
})

test('目标父目录被换成链接时拒绝逃逸', moveOptions, async (t) => {
  const { butler, root, rootPath, outside } = await fixture(t)
  await writeFile(join(rootPath, 'file.txt'), 'content')
  await mkdir(join(rootPath, '文档'))
  const plan = await planned(butler, root)
  await rename(join(rootPath, '文档'), join(outside, 'moved'))
  await symlink(outside, join(rootPath, '文档'))
  const batch = submit(butler, plan)
  assert.equal((await butler.operations.wait(batch.id)).successCount, 0)
  assert.equal(await readFile(join(rootPath, 'file.txt'), 'utf8'), 'content')
  await assert.rejects(readFile(join(outside, 'file.txt')), { code: 'ENOENT' })
})

test('取消批次、过期审批和撤销根目录权限分别能阻止操作', moveOptions, async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await writeFile(join(rootPath, 'file.txt'), 'content')
  const initial = await planned(butler, root)
  const expired = butler.operations.approve(initial.id, initial.digest, subject)
  const db = new DatabaseSync(join(config.stateDir, 'butler.sqlite3'))
  db.prepare("UPDATE approvals SET data=json_set(data, '$.expiresAt', 0) WHERE token_hash=?")
    .run(createHash('sha256').update(expired.token).digest('hex'))
  db.close()
  assert.throws(() => butler.operations.start(initial.id, initial.digest, expired.token, subject), { code: 'SFB_APPROVAL_EXPIRED' })
  const batch = submit(butler, initial)
  assert.equal(butler.operations.cancel(batch.id), true)
  assert.equal((await butler.operations.wait(batch.id)).status, 'cancelled')
  const next = await planned(butler, root)
  const approved = butler.operations.approve(next.id, next.digest, subject)
  assert.equal(butler.revoke(root.id), true)
  assert.throws(() => butler.operations.start(next.id, next.digest, approved.token, subject), { code: 'SFB_APPROVAL_REQUIRED' })
  assert.equal(await readFile(join(rootPath, 'file.txt'), 'utf8'), 'content')
  assert.equal(butler.history()[0].id, batch.id)
  assert.deepEqual(butler.history(0, 25, undefined, true), [])
})

for (const point of ['before-move', 'after-move', 'native-after-move']) {
  test(`进程中断后只核实预备日志和磁盘状态（${point}）`, point === 'native-after-move' ? moveOptions : {}, async (t) => {
    const { butler, root, rootPath, config } = await fixture(t)
    await writeFile(join(rootPath, 'file.txt'), 'content')
    const plan = await planned(butler, root)
    await butler.close()
    const child = spawnSync(process.execPath, ['test/recovery-child.mjs', config.stateDir, plan.id, point], {
      cwd: resolvedPath, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(child.signal, 'SIGKILL', child.stderr)
    const reopened = new Butler(config)
    t.after(() => reopened.close())
    const batch = reopened.history()[0]
    const entry = reopened.batch(batch.id).entries[0]
    const moved = point !== 'before-move'
    assert.equal(entry.state, moved ? 'succeeded' : 'skipped')
    assert.ok(batch.finishedAt)
    assert.equal(batch.status, moved ? 'completed' : 'failed')
    const observed = reopened.operations.reconcile(batch.id)
    assert.equal(observed.finishedAt, batch.finishedAt)
    assert.ok(observed.lastReconciledAt >= batch.finishedAt)
    assert.equal(reopened.recovery(0, 25, moved)[0].id, batch.id)
    if (moved) assert.equal(reopened.recovery(0, 25).length, 0)
    const check = reopened.operations.inspect(batch.id, 0, 25)
    assert.equal(check.entries[0].sourceState, moved ? 'missing' : 'matches')
    assert.equal(check.entries[0].targetState, moved ? 'matches' : 'missing')
    assert.equal(check.canRetry, !moved)
    if (!moved) {
      const retry = reopened.operations.retryPreview(batch.id)
      assert.notEqual(retry.id, plan.id)
      assert.equal(reopened.operations.retryPreview(batch.id).id, retry.id)
      reopened.operations.discard(retry.id, retry.digest)
      const ready = reopened.operations.inspect(batch.id, 0, 1).entries[0].resolution
      assert.equal(ready.state, 'ready')
      reopened.operations.abandon(entry.operation.id, ready.version, 'owner')
      assert.equal(reopened.recovery(0, 25).length, 0)
      assert.throws(() => reopened.operations.retryPreview(batch.id), { code: 'SFB_PLAN_EMPTY' })
      assert.equal(retry.operationCount, 1)
      assert.equal(await readFile(join(rootPath, 'file.txt'), 'utf8'), 'content')
    }
    assert.equal(await readFile(join(rootPath, moved ? '文档/file.txt' : 'file.txt'), 'utf8'), 'content')
    await assert.rejects(readFile(join(rootPath, moved ? 'file.txt' : '文档/file.txt')), { code: 'ENOENT' })
  })
}

test('写入结果事务回滚后仍通过已提交的 prepared 核实，且执行不持 SQLite 写锁', async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await writeFile(join(rootPath, 'file.txt'), 'intact')
  const plan = await planned(butler, root)
  t.mock.method(Guard.prototype, 'capability', () => ({ canExecute: true }))
  let calls = 0
  t.mock.method(Guard.prototype, 'move', async function (entryRoot, operation) {
    calls++
    const separate = new DatabaseSync(join(config.stateDir, 'butler.sqlite3'))
    try {
      separate.exec('BEGIN IMMEDIATE')
      assert.equal(separate.prepare('SELECT state FROM operation_journal WHERE id=?').get(operation.id).state, 'prepared')
      separate.exec('COMMIT')
    } finally {
      separate.close()
    }
    const target = join(rootPath, operation.target)
    await mkdir(dirname(target), { recursive: true })
    await rename(join(rootPath, operation.source), target)
    return this.status(entryRoot, operation.target)
  })
  const save = Store.prototype.saveBatch
  let rolledBack = false
  t.mock.method(Store.prototype, 'saveBatch', function (batch) {
    if (!batch.finishedAt && !rolledBack && batch.successCount) {
      rolledBack = true
      throw new Error('test result commit failure')
    }
    return save.call(this, batch)
  })
  const batch = await butler.operations.wait(submit(butler, plan).id)
  assert.equal(calls, 1)
  assert.equal(rolledBack, true)
  assert.equal(batch.interrupted, true)
  assert.equal(butler.batch(batch.id).entries[0].state, 'succeeded')
  assert.equal(await readFile(join(rootPath, '文档/file.txt'), 'utf8'), 'intact')
})

test('沙箱不可用时扫描和预览可用，显式拒绝审批', async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  await writeFile(join(rootPath, 'file.txt'), 'intact')
  const plan = await planned(butler, root)
  if (process.env.SFB_TEST_NO_SANDBOX !== '1') {
    t.mock.method(Guard.prototype, 'capability', () => ({
      readable: true, canPreview: true, canExecute: false, sandbox: false, code: 'SFB_SANDBOX_UNAVAILABLE',
    }))
  }
  const capability = butler.rootCapability(root.id)
  assert.equal(capability.canPreview, true)
  assert.equal(capability.canExecute, false)
  assert.equal(capability.code, 'SFB_SANDBOX_UNAVAILABLE')
  assert.equal(plan.operationCount, 1)
  assert.throws(() => submit(butler, plan), { code: 'SFB_SANDBOX_UNAVAILABLE' })
  assert.equal(await readFile(join(rootPath, 'file.txt'), 'utf8'), 'intact')
})

test('报告按日志序号分段读取，跨页完整且有序', async (t) => {
  const { butler, root, config } = await fixture(t)
  const id = randomUUID()
  const entries = Array.from({ length: 405 }, (_, ordinal) => ({
    operation: { id: randomUUID(), source: `${ordinal}.txt` }, state: 'skipped',
  }))
  const store = new Store(config.stateDir, new Guard(config.stateDir))
  try {
    store.transaction(() => store.beginBatch({
      id, rootId: root.id, planId: randomUUID(), startedAt: Date.now(), operationCount: entries.length,
    }, entries))
  } finally {
    store.close()
  }
  const pages = [...butler.reportEntries(id)]
  assert.deepEqual(pages.map((page) => page.length), [200, 200, 5])
  assert.deepEqual(pages.flat(), entries)
})

test('状态不明的路径冻结跨重叠目录和重新授权生效', moveOptions, async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await writeFile(join(rootPath, 'file.txt'), 'initial')
  const plan = await planned(butler, root)
  await butler.close()
  const child = spawnSync(process.execPath, ['test/recovery-child.mjs', config.stateDir, plan.id, 'before-move'], {
    cwd: resolvedPath, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  await writeFile(join(rootPath, 'file.txt'), 'changed')
  const reopened = new Butler(config)
  t.after(() => reopened.close())
  const old = reopened.recovery(0, 25)[0]
  assert.equal(old.recoveryCount, 1)
  assert.equal(reopened.operations.inspect(old.id, 0, 25).entries[0].sourceState, 'differs')
  assert.equal(reopened.revoke(root.id), true)
  const parent = reopened.authorize(join(rootPath, '..'), 6, ['state', 'outside'], false, true)
  const fresh = await planned(reopened, parent)
  const result = await reopened.operations.wait(submit(reopened, fresh).id)
  assert.equal(result.successCount, 0)
  assert.equal(reopened.batch(result.id).entries[0].code, 'SFB_RECOVERY_REQUIRED')
  assert.equal(await readFile(join(rootPath, 'file.txt'), 'utf8'), 'changed')
})

test('80 文件演示完成扫描、去重、预览、执行与恢复', moveOptions, async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  const originals = new Map()
  const types = [
    ['pdf', '%PDF-1.7 ', 20], ['png', 'image ', 20], ['zip', 'archive ', 10],
    ['dmg', 'installer ', 10], ['txt', 'text ', 10],
  ]
  for (const [extension, prefix, total] of types) {
    for (let index = 0; index < total; index++) originals.set(`file-${index}.${extension}`, prefix + index)
  }
  for (let index = 0; index < 5; index++) originals.set(`copy-${index}.png`, 'image ' + index)
  await mkdir(join(rootPath, '文档'))
  for (let index = 0; index < 5; index++) originals.set(`文档/file-${index}.pdf`, 'target preserved ' + index)
  await Promise.all([...originals].map(([file, content]) => writeFile(join(rootPath, file), content)))
  const plan = await planned(butler, root)
  assert.equal(plan.operations.length, 80)
  assert.equal(plan.operationCount, 70)
  assert.equal(plan.operations.filter((op) => op.conflict === 'SFB_TARGET_EXISTS').length, 5)
  assert.equal((await butler.duplicates(plan.scanId)).groupCount, 5)
  const batch = submit(butler, plan)
  const result = await butler.operations.wait(batch.id)
  assert.equal(result.successCount, 70)
  assert.equal(result.skippedCount, 10)
  const reversal = submit(butler, butler.undoPreview(batch.id))
  assert.equal((await butler.operations.wait(reversal.id)).successCount, 70)
  for (const [file, content] of originals) assert.equal(await readFile(join(rootPath, file), 'utf8'), content)
})

test('预览按 NFD 字节预算跳过过长目标，不创建任何父目录', async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  await writeFile(join(rootPath, 'a.txt'), 'original')
  const directory = Array(5).fill('中'.repeat(70)).join('/')
  const plan = await planned(butler, root, { relativeDirectory: directory })
  assert.equal(plan.operations[0].conflict, 'SFB_INVALID_TARGET')
  assert.equal(plan.operationCount, 0)
  await assert.rejects(readFile(join(rootPath, directory.split('/')[0])), { code: 'ENOENT' })
})

test('同名父目录替换和大小写变化区别于文件冲突', moveOptions, async (t) => {
  const { butler, root, rootPath, outside } = await fixture(t)
  await writeFile(join(rootPath, 'a.txt'), 'original')
  await mkdir(join(rootPath, 'Reports'))
  const plan = await planned(butler, root, { relativeDirectory: 'Reports' })
  const other = await butler.createPlan(plan.scanId, { relativeDirectory: 'reports' })
  assert.equal(other.operations[0].conflict, 'SFB_PARENT_CHANGED')
  await rename(join(rootPath, 'Reports'), join(outside, 'old'))
  await mkdir(join(rootPath, 'Reports'))
  const result = await butler.operations.wait(submit(butler, plan).id)
  assert.equal(butler.batch(result.id).entries[0].code, 'SFB_PARENT_CHANGED')
  assert.equal(await readFile(join(rootPath, 'a.txt'), 'utf8'), 'original')
})

test('目录排除在递归前按卷规范化，近似前缀仍可读', async (t) => {
  const { butler, rootPath, root } = await fixture(t)
  butler.revoke(root.id)
  const dir = root.caseSensitive ? 'Café' : 'CAFÉ'
  assert.throws(() => butler.authorize(rootPath, 6, ['/**']), { code: 'SFB_INVALID_CONFIG' })
  const grant = butler.authorize(rootPath, 6, ['Cafe\u0301/**', '缓存/'])
  for (const path of [dir, dir + '2', '缓存']) {
    await mkdir(join(rootPath, path))
    await writeFile(join(rootPath, path, 'a.txt'), 'data')
  }
  const list = t.mock.method(Guard.prototype, 'list')
  const scan = await butler.waitForScan(butler.startScan(grant.id).id)
  assert.equal(scan.files, 1)
  assert.equal(scan.directories, 1)
  assert.equal(list.mock.calls.some(({ arguments: [, path] }) => path === dir), false)
})

test('路径长度包括终止符，在边界内往返，超出即保留', moveOptions, async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  await writeFile(join(rootPath, 'a.txt'), 'content')
  const scan = await butler.waitForScan(butler.startScan(root.id).id)
  for (const length of [1022, 1023, 1024]) {
    const start = Array(4).fill('x'.repeat(200)).join('/')
    const extra = length - Buffer.byteLength(join(rootPath, start, 'a.txt')) - 1
    const relativeDirectory = start + '/' + 'y'.repeat(extra)
    const plan = await butler.createPlan(scan.id, { relativeDirectory })
    if (length >= 1024) {
      assert.equal(plan.operations[0].conflict, 'SFB_INVALID_TARGET')
      continue
    }
    const moved = await butler.operations.wait(submit(butler, plan).id)
    assert.equal(moved.successCount, 1, JSON.stringify(butler.batch(moved.id).entries))
    const undo = await butler.operations.wait(submit(butler, butler.undoPreview(moved.id)).id)
    assert.equal(undo.successCount, 1)
    assert.equal(await readFile(join(rootPath, 'a.txt'), 'utf8'), 'content')
    scan.id = (await butler.waitForScan(butler.startScan(root.id).id)).id
  }
})

test('持锁窗口已提交的同一批准只返回原回执，取消复核保留原状态', moveOptions, async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await writeFile(join(rootPath, 'a.txt'), 'a')
  const plan = await planned(butler, root)
  const other = new Butler(config)
  t.after(() => other.close())
  const { token } = butler.operations.approve(plan.id, plan.digest, subject)
  const batch = butler.operations.start(plan.id, plan.digest, token, subject)
  assert.equal(other.operations.start(plan.id, plan.digest, token, subject).id, batch.id)
  assert.equal(other.history().length, 1)
  other.operations.cancel(batch.id)
  const result = await butler.operations.wait(batch.id)
  assert.equal(other.operations.reconcile(batch.id).status, 'cancelled')
  assert.equal(other.operations.batch(batch.id).finishedAt, result.finishedAt)
  assert.equal(other.batch(batch.id).entries.length, 1)
})

test('搜索三选一后仅移动匹配文件，原规则变化不阻止撤销', moveOptions, async (t) => {
  const { butler, root, rootPath } = await fixture(t)
  for (const name of ['合同.txt', 'third.txt', 'image.md']) await writeFile(join(rootPath, name), name)
  const scan = await butler.waitForScan(butler.startScan(root.id).id)
  const { scope } = butler.search(scan.id, { name: '合同', extension: 'txt' })
  const plan = await butler.createPlan(scan.id, { scope })
  const batch = await butler.operations.wait(submit(butler, plan).id)
  assert.equal(batch.successCount, 1)
  assert.equal(batch.listedCount, 1)
  for (const name of ['third.txt', 'image.md']) assert.equal(await readFile(join(rootPath, name), 'utf8'), name)
  butler.setRules([{ id: '1', name: '保留', when: {}, action: { skip: true } }])
  assert.equal((await butler.operations.wait(submit(butler, butler.undoPreview(batch.id)).id)).successCount, 1)
  assert.equal(await readFile(join(rootPath, '合同.txt'), 'utf8'), '合同.txt')
})

test('人工结案绑定观察版本和当前主体，保留原证据且不写文件', async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  const source = join(rootPath, 'a.txt')
  await writeFile(source, 'before')
  const plan = await planned(butler, root)
  await butler.close()
  const child = spawnSync(process.execPath, ['test/recovery-child.mjs', config.stateDir, plan.id, 'before-move'], { cwd: resolvedPath })
  assert.equal(child.signal, 'SIGKILL')
  await writeFile(source, 'different')
  const service = new Butler(config)
  t.after(() => service.close())
  const batch = service.recovery(0, 10)[0]
  const id = plan.operations[0].id
  const observe = () => service.operations.observeManual(id, 'owner')
  const old = observe()
  assert.throws(() => service.operations.closeManual(id, 'other', old.token), { code: 'SFB_RECOVERY_STALE' })
  await writeFile(source, 'new evidence')
  assert.throws(() => service.operations.closeManual(id, 'owner', old.token), { code: 'SFB_RECOVERY_STALE' })
  const next = observe()
  const running = service.startScan(root.id)
  assert.equal(service.operations.closeManual(id, 'owner', next.token).state, 'resolved_manual')
  assert.equal(service.capacity(root.id).find((r) => r.id === running.id).status, 'cancelled')
  assert.deepEqual(service.cleanIndex(root.id, running.id, null), { deleted: true })
  assert.equal(service.recovery(0, 10).length, 0)
  assert.equal(service.operations.reconcile(batch.id).successCount, 0)
  assert.equal(service.batch(batch.id).entries[0].state, 'needs_recovery')
  assert.equal(service.batch(batch.id).entries[0].resolution.state, 'resolved_manual')
  assert.throws(() => service.status(plan.scanId), { code: 'SFB_SCAN_NOT_FOUND' })
  assert.equal(await readFile(source, 'utf8'), 'new evidence')
})

test('重试预览按原项互斥，部分启动只结清成功项，重启不复活', moveOptions, async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  await Promise.all(['a.txt','b.txt'].map((name) => writeFile(join(rootPath, name), name)))
  const plan = await planned(butler, root)
  const store = new Store(config.stateDir, new Guard(config.stateDir))
  const id = randomUUID()
  store.transaction(() => store.beginBatch({
    id, planId: plan.id, planDigest: plan.digest, rootId: root.id, rootPath, scanId: plan.scanId,
    ruleVersion: plan.ruleVersion, startedAt: Date.now(), kind: 'organize', status: 'running', operationCount: 2,
  }, plan.operations.map((operation) => ({ operation, state: 'pending' }))))
  store.close()
  await butler.close()
  const first = new Butler(config)
  const second = new Butler(config)
  t.after(async () => { await first.close(); await second.close() })
  first.setRules([{ id: '1', name: '图片', when: { extensions: ['png'] }, action: { skip: true } }])
  const retry = first.operations.retryPreview(id)
  assert.equal(second.operations.retryPreview(id).id, retry.id)
  const selected = first.operations.edit(retry.id, retry.digest, [{ id: retry.operations[1].id, selected: false }])
  const done = await first.operations.wait(submit(first, selected).id)
  assert.equal(done.status, 'completed')
  assert.equal(done.successCount, 1)
  assert.equal(done.unselectedCount, 1)
  assert.equal(second.recovery(0, 25)[0].items, 1)
  const item = second.operations.inspect(id, 0, 25).entries[1]
  second.operations.abandon(item.operation.id, item.resolution.version, subject)
  assert.equal(first.recovery(0, 25).length, 0)
  assert.equal(await readFile(join(rootPath, '文档/a.txt'), 'utf8'), 'a.txt')
  assert.equal(await readFile(join(rootPath, 'b.txt'), 'utf8'), 'b.txt')
  await first.close()
  await second.close()
  const final = new Butler(config)
  t.after(() => final.close())
  assert.equal(final.recovery(0, 25).length, 0)
  assert.equal(final.recovery(0, 25, true)[0].items, 2)
})

test('中断前已失败和冲突跳过的条目不进入恢复统计', async (t) => {
  const { butler, root, rootPath, config } = await fixture(t)
  for (const file of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(rootPath, file), file)
  const plan = await planned(butler, root)
  const store = new Store(config.stateDir, new Guard(config.stateDir))
  const id = randomUUID()
  try {
    store.transaction(() => store.beginBatch({
      id, planId: plan.id, planDigest: plan.digest, rootId: root.id, rootPath, scanId: plan.scanId,
      ruleVersion: plan.ruleVersion, startedAt: Date.now(), kind: 'organize', status: 'running', operationCount: 3,
    }, [
      { operation: plan.operations[0], state: 'failed', code: 'SFB_PERMISSION_DENIED' },
      { operation: plan.operations[1], state: 'skipped', code: 'SFB_TARGET_EXISTS' },
      { operation: plan.operations[2], state: 'pending' },
    ]))
  } finally { store.close() }
  await butler.close()
  const restarted = new Butler(config)
  t.after(() => restarted.close())
  assert.equal(restarted.recovery(0, 25)[0].items, 1)
  assert.deepEqual(restarted.recovery(0, 25, true), [])
})

test('索引清理识别超时与取消，查重共享锁数量有界', async (t) => {
  const { config, root, butler } = await fixture(t)
  const store = new Store(config.stateDir, new Guard(config.stateDir))
  t.after(() => store.close())
  for (const cancelled of [false, true]) {
    const id = randomUUID()
    store.addScan({ id, rootId: root.id, status: 'running', startedAt: Date.now() - 180_000, warnings: [] })
    if (cancelled) store.requestCancel(id)
    assert.equal(store.scan(id).status, cancelled ? 'cancelled' : 'failed')
    assert.equal(butler.capacity(root.id)[0].status, store.scan(id).status)
    const release = store.holdScan(id)
    try { assert.throws(() => butler.cleanIndex(root.id, id, null), { code: 'SFB_BUSY' }) }
    finally { release() }
    assert.ok(butler.cleanIndex(root.id, id, null).deleted)
  }
  const { readdir } = await import('node:fs/promises')
  assert.deepEqual((await readdir(config.stateDir)).filter((name) => name.startsWith('scan-')), [])
})

test('只读祖先下可写子目录支持重命名和撤销，直接父目录仍须可写', moveOptions, async (t) => {
  const { root, butler, rootPath } = await fixture(t)
  const parent = join(rootPath, 'ro'), child = join(parent, 'sub')
  await mkdir(child, { recursive: true })
  await writeFile(join(child, 'a.txt'), 'data')
  await chmod(parent, 0o500)
  try {
    const plan = await planned(butler, root, { mode: 'rename', renameTemplate: 'b' })
    const batch = await butler.operations.wait(submit(butler, plan).id)
    assert.equal(await readFile(join(child, 'b.txt'), 'utf8'), 'data')
    assert.equal((await butler.operations.wait(submit(butler, butler.undoPreview(batch.id)).id)).successCount, 1)
    await chmod(child, 0o500)
    const blocked = await planned(butler, root, { mode: 'rename', renameTemplate: 'b' })
    assert.equal(blocked.operations[0].conflict, 'SFB_PERMISSION_DENIED')
  } finally { await chmod(parent, 0o700); await chmod(child, 0o700) }
})

test('查重隔离真实执行、二次查重不反向隔离或嵌套、保留项变化阻止执行且可完整撤销', moveOptions, async (t) => {
  const waitDup = async (butler, scanId) => {
    const { jobId } = butler.startDuplicates(subject, scanId)
    for (let i = 0; i < 300; i++) {
      const { status } = butler.duplicateStatus(subject, jobId)
      if (!['queued', 'running'].includes(status)) return { jobId, ...butler.duplicatePage(subject, jobId, 0, 25) }
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.fail('查重超时')
  }
  // 1) Lowercase a.txt/b.txt and Uppercase A.txt/B.txt + sibling _待核对重复_备份
  for (const [keepName, copyName] of [['a.txt', 'b.txt'], ['A.txt', 'B.txt']]) {
    const { root, butler, rootPath } = await fixture(t)
    await writeFile(join(rootPath, keepName), 'same-content-' + keepName)
    await writeFile(join(rootPath, copyName), 'same-content-' + keepName)
    await mkdir(join(rootPath, '_待核对重复_备份'))
    await writeFile(join(rootPath, '_待核对重复_备份', 'c.txt'), 'other-dup')
    await writeFile(join(rootPath, 'd.txt'), 'other-dup')
    const s1 = await butler.waitForScan(butler.startScan(root.id).id)
    const d1 = await waitDup(butler, s1.id)
    assert.equal(d1.groupCount, 2, '近似前缀目录 _待核对重复_备份 不应被误排除')
    const mainGroup = d1.groups.find((g) => g.paths.includes(keepName))
    const plan = await butler.duplicateQuarantinePlan(subject, d1.jobId, mainGroup.id)
    assert.equal(plan.operationCount, 1)
    assert.equal(plan.operations[0].source, copyName)
    assert.equal(plan.operations[0].target, `_待核对重复/${copyName}`)
    const batch = await butler.operations.wait(submit(butler, plan).id)
    assert.equal(batch.successCount, 1)
    assert.equal(await readFile(join(rootPath, keepName), 'utf8'), 'same-content-' + keepName)
    assert.equal(await readFile(join(rootPath, '_待核对重复', copyName), 'utf8'), 'same-content-' + keepName)
    // Re-scan & re-check duplicates: isolated file must NOT cause reverse-quarantine or nesting
    const s2 = await butler.waitForScan(butler.startScan(root.id).id)
    const d2 = await waitDup(butler, s2.id)
    assert.equal(d2.groups.some((g) => g.paths.includes(keepName)), false)
    assert.equal(d2.groups.some((g) => g.paths.some((p) => p.startsWith('_待核对重复/'))), false)
    // Undo restores original copy cleanly
    const undoPlan = butler.undoPreview(batch.id)
    const undoBatch = await butler.operations.wait(submit(butler, undoPlan).id)
    assert.equal(undoBatch.successCount, 1)
    assert.equal(await readFile(join(rootPath, copyName), 'utf8'), 'same-content-' + keepName)
    await assert.rejects(readFile(join(rootPath, '_待核对重复', copyName)), { code: 'ENOENT' })
  }
  // 2) Keep modified/removed between preview -> approve -> start blocks quarantine
  const { root, butler, rootPath } = await fixture(t)
  await writeFile(join(rootPath, 'k1.txt'), 'dup-1')
  await writeFile(join(rootPath, 'k2.txt'), 'dup-1')
  const s = await butler.waitForScan(butler.startScan(root.id).id)
  const d = await waitDup(butler, s.id)
  const plan = await butler.duplicateQuarantinePlan(subject, d.jobId)
  // Approve before keep disappears, then remove keep before start
  const grant = butler.operations.approve(plan.id, plan.digest, subject)
  await rm(join(rootPath, 'k1.txt'))
  assert.throws(() => butler.operations.start(plan.id, plan.digest, grant.token, subject), { code: 'SFB_FILE_CHANGED' })
  assert.equal(await readFile(join(rootPath, 'k2.txt'), 'utf8'), 'dup-1')
  // New approve after keep disappeared also fails with SFB_FILE_CHANGED
  assert.throws(() => butler.operations.approve(plan.id, plan.digest, subject), { code: 'SFB_FILE_CHANGED' })
})
