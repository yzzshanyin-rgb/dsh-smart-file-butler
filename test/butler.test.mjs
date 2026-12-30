import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, link, writeFile } from 'node:fs/promises'
import { resolvedPath } from './fixture.mjs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { Butler } from '../dist/butler.js'
import { classify } from '../dist/classification.js'
import { settings } from '../dist/config.js'
import { toolsFor } from '../dist/tools.js'

async function fixture(t, overrides = {}) {
  const work = await mkdtemp(join(resolvedPath, '.sfb-test-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const config = settings({ ...overrides, stateDir: join(work, 'state') })
  const rootPath = join(work, '整理 资料')
  const outside = join(work, '隔离测试')
  await Promise.all([mkdir(rootPath), mkdir(outside)])
  const butler = new Butler(config)
  t.after(() => butler.close())
  return { config, rootPath, outside, butler }
}

async function scan(butler, root, options) {
  const job = butler.startScan(root.id, options)
  assert.equal(job.status, 'pending')
  return butler.waitForScan(job.id)
}

async function duplicateReport(butler, scanId) {
  const { jobId } = butler.startDuplicates('web', scanId)
  for (let i = 0; i < 300; i++) {
    const { status } = butler.duplicateStatus('web', jobId)
    if (!['queued', 'running'].includes(status)) return { jobId, ...butler.duplicatePage('web', jobId, 0, 25) }
    await setTimeout(10)
  }
  assert.fail('查重超时')
}

test('文件签名优先，未知扩展名保持未分类', () => {
  assert.equal(classify('wrong.jpg', Buffer.from('%PDF-1.7')).mimeType, 'application/pdf')
  assert.equal(classify('sheet.xlsx', Buffer.from('504b0304', 'hex')).category, '表格')
  assert.equal(classify('unknown.abc', Buffer.alloc(0)).method, 'unknown')
  assert.equal(classify('calendar.ics', Buffer.alloc(0)).mimeType, 'text/calendar')
  assert.equal(classify('ebook.epub', Buffer.from('504b0304', 'hex')).category, '文档')
})

test('扫描 Unicode 路径、深度、排除目录、隐藏文件和符号链接', async (t) => {
  const { rootPath, outside, butler } = await fixture(t)
  for (const dir of ['素材', '忽略', '.git']) await mkdir(join(rootPath, dir))
  await writeFile(join(rootPath, '素材', '图 片.txt'), 'text')
  await writeFile(join(rootPath, '忽略', '忽略.txt'), 'text')
  await writeFile(join(rootPath, '.git', 'readme.txt'), 'text')
  await writeFile(join(rootPath, '.隐私'), 'hidden')
  await writeFile(join(rootPath, '.env.local'), 'secret')
  await writeFile(join(outside, '外部.txt'), 'outside')
  await symlink(outside, join(rootPath, '链接'))
  await symlink(join(outside, '外部.txt'), join(rootPath, '链接文件'))
  const root = butler.authorize(rootPath, 3, ['忽略'])
  const shallow = await scan(butler, root, { recursive: false })
  assert.deepEqual([shallow.files, shallow.directories], [0, 1])
  const finished = await scan(butler, root, { includeHidden: true })
  assert.equal(finished.status, 'completed')
  assert.deepEqual(butler.status(finished.id, false, 0, 20).entries.map((entry) => entry.relativePath),
    ['.隐私', '素材', '素材/图 片.txt'])
  assert.equal(finished.skipped, 5)
  assert.throws(() => butler.authorize('/'), { code: 'SFB_PATH_ESCAPE' })
  assert.throws(() => butler.authorize(resolvedPath + '/missing'), { code: 'SFB_SOURCE_NOT_FOUND' })
})

test('授权仅在本机可见，显式共享后模型只能取得相对路径', async (t) => {
  const { rootPath, outside, butler } = await fixture(t)
  const local = butler.authorize(rootPath)
  const shared = butler.authorize(outside, 4, [], true)
  await writeFile(join(outside, 'share.txt'), 'do not send this text to the model')
  const result = await scan(butler, shared)
  const registry = Object.fromEntries(toolsFor(butler).map((tool) => [tool.name, tool]))
  const invoke = (name, args) => registry[`smart_file_${name}`].execute(args, { signal: new AbortController().signal })
  assert.deepEqual(await invoke('roots', {}), { ok: true, data: [{ id: shared.id, maxDepth: 4 }] })
  assert.equal((await invoke('scan', { rootId: local.id })).error.code, 'SFB_ROOT_NOT_AUTHORIZED')
  assert.equal((await invoke('plan_detail', { planId: '伪造' })).error.code, 'SFB_PLAN_NOT_FOUND')
  const status = await invoke('scan_status', { scanId: result.id })
  assert.equal(status.data.entries[0].relativePath, 'share.txt')
  for (const invalid of ['abc', NaN, Infinity, 1.2]) {
    await assert.rejects(invoke('scan_status', { scanId: result.id, offset: invalid, limit: invalid }), { code: 'INVALID_ARGS' })
  }
  const unsafe = Number.MAX_SAFE_INTEGER + 1
  assert.equal((await invoke('scan_status', { scanId: result.id, offset: unsafe, limit: unsafe })).data.entries[0].relativePath, 'share.txt')
  assert.equal((await invoke('scan_status', { scanId: result.id, limit: -5 })).data.entries.length, 0)
  assert.ok(!JSON.stringify(status).includes(outside))
  assert.ok(!JSON.stringify(status).includes('do not send'))
  assert.ok(!Object.keys(registry).some((name) => /apply|undo$|authorize|revoke/.test(name)))
})

test('授权目录被替换时拒绝读取，授权撤销使原记录和预览失效', async (t) => {
  const { rootPath, outside, butler } = await fixture(t)
  const root = butler.authorize(rootPath)
  await writeFile(join(rootPath, 'sample.txt'), 'one')
  const first = await scan(butler, root)
  const plan = await butler.createPlan(first.id)
  await rename(rootPath, join(outside, 'moved'))
  await mkdir(rootPath)
  await writeFile(join(rootPath, 'new.txt'), 'two')
  const changed = await scan(butler, root)
  assert.equal(changed.status, 'failed')
  assert.equal(changed.warnings[0].code, 'SFB_ROOT_NOT_AUTHORIZED')
  assert.equal(butler.revoke(root.id), true)
  assert.throws(() => butler.startScan(root.id), { code: 'SFB_ROOT_NOT_AUTHORIZED' })
  assert.throws(() => butler.status(first.id), { code: 'SFB_SCAN_NOT_FOUND' })
  assert.throws(() => butler.plan(plan.id), { code: 'SFB_PLAN_NOT_FOUND' })
})

test('跨进程连接可取消扫描，数量限制会标明结果不完整', async (t) => {
  const { rootPath, config, butler } = await fixture(t, { maxFiles: 2 })
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(rootPath, name), name)
  const root = butler.authorize(rootPath)
  const observer = new Butler(config)
  t.after(() => observer.close())
  const pending = butler.startScan(root.id)
  assert.equal(observer.cancelScan(pending.id), true)
  assert.equal((await butler.waitForScan(pending.id)).status, 'cancelled')
  assert.equal(observer.status(pending.id).files, 0)
  const partial = await scan(butler, root)
  assert.equal(partial.status, 'partial')
  assert.equal(partial.limited, true)
  assert.equal(partial.files, 2)
  const result = await duplicateReport(butler, partial.id)
  assert.equal(result.scanPartial, true)
  assert.equal(result.failed, 0)
  assert.equal(result.totalPaths, 0)
  assert.equal(result.totalRedundantBytes, 0)
})

test('预览展示冲突、拒绝路径逃逸，并始终保持原文件状态', async (t) => {
  const { rootPath, outside, butler } = await fixture(t)
  const root = butler.authorize(rootPath)
  await mkdir(join(rootPath, '文档'))
  await writeFile(join(rootPath, '文档', 'REPORT.PDF'), '%PDF-existing')
  await writeFile(join(rootPath, 'report.pdf'), '%PDF-new')
  await writeFile(join(rootPath, 'rename.txt'), 'original')
  await writeFile(join(rootPath, 'empty.unknown'), '')
  await symlink(outside, join(rootPath, 'redirect'))
  const finished = await scan(butler, root)
  const standard = await butler.createPlan(finished.id)
  const bySource = Object.fromEntries(standard.operations.map((op) => [op.source, op]))
  assert.equal(bySource['report.pdf'].conflict, 'SFB_TARGET_EXISTS')
  assert.equal(bySource['empty.unknown'].type, 'SKIP')
  assert.equal(bySource['rename.txt'].target, '文档/rename.txt')
  await assert.rejects(butler.createPlan(finished.id, { relativeDirectory: '../outside' }), { code: 'SFB_PATH_ESCAPE' })
  await assert.rejects(butler.createPlan(finished.id, { relativeDirectory: '/outside' }), { code: 'SFB_PATH_ESCAPE' })
  const linkPlan = await butler.createPlan(finished.id, { relativeDirectory: 'redirect/inside' })
  assert.ok(linkPlan.operations.every((op) => op.type === 'SKIP' && op.conflict === 'SFB_SYMLINK_DENIED'))
  await writeFile(join(rootPath, 'rename.txt'), 'external edit')
  const stale = await butler.createPlan(finished.id, { mode: 'rename', renameTemplate: '{date}_{seq}' })
  assert.equal(stale.operations.find((op) => op.source === 'rename.txt').conflict, 'SFB_FILE_CHANGED')
  assert.match(stale.operations.find((op) => op.source === 'report.pdf').target, /^\d{4}-\d{2}-\d{2}_\d+\.pdf$/)
  assert.equal(await readFile(join(rootPath, '文档', 'REPORT.PDF'), 'utf8'), '%PDF-existing')
  assert.deepEqual(await readdir(outside), [])
})

test('规则优先级、并列冲突、保留扩展名与命名校验', async (t) => {
  const { rootPath, butler } = await fixture(t)
  const root = butler.authorize(rootPath)
  await writeFile(join(rootPath, '一.txt'), 'one')
  await writeFile(join(rootPath, '二.txt'), 'two')
  const finished = await scan(butler, root)
  const first = { id: 'one', name: '最高优先级', priority: 5, when: { extensions: ['.txt'] }, action: { rename: '新名字' } }
  const second = { id: 'two', name: '另一个规则', priority: 1, when: {}, action: { directory: '其他分类' } }
  butler.setRules([first, second])
  const plan = await butler.createPlan(finished.id, { mode: 'rename' })
  assert.deepEqual(plan.operations.map((op) => op.target), ['新名字.txt', '新名字_2.txt'])
  assert.ok(plan.operations.every((op) => op.reason.includes('优先')))
  butler.setRules([first, { ...second, priority: 5 }], butler.ruleSettings().rulesRevision)
  assert.ok((await butler.createPlan(finished.id)).operations.every((op) => op.conflict === 'SFB_RULE_CONFLICT'))
  assert.throws(() => butler.setRules([{ ...first, action: { directory: 'CON' } }]), { code: 'SFB_INVALID_RULE' })
  assert.equal(butler.rules().length, 2)
  await assert.rejects(butler.createPlan(finished.id, { renameTemplate: '../{name}' }), { code: 'SFB_INVALID_TEMPLATE' })
})

test('重复文件流式哈希排除同大小不同内容，硬链接不计重复空间', async (t) => {
  const { rootPath, butler } = await fixture(t)
  const root = butler.authorize(rootPath)
  const content = Buffer.alloc(3 * 65536, 8)
  await writeFile(join(rootPath, 'A.bin'), content)
  await writeFile(join(rootPath, 'B.bin'), content)
  await writeFile(join(rootPath, 'C.bin'), Buffer.alloc(content.length, 7))
  await link(join(rootPath, 'A.bin'), join(rootPath, 'hard.bin'))
  const finished = await scan(butler, root)
  const result = await butler.duplicates(finished.id)
  assert.equal(result.failed, 0, JSON.stringify(result.warnings))
  assert.equal(result.groupCount, 1)
  assert.deepEqual(result.groups[0].paths, ['A.bin', 'B.bin', 'hard.bin'])
  assert.equal(result.groups[0].redundantBytes, content.length)
  await writeFile(join(rootPath, 'B.bin'), content.subarray(1))
  const updated = await butler.duplicates(finished.id)
  assert.equal(updated.failed, 1)
  assert.equal(updated.warnings[0].code, 'SFB_FILE_CHANGED')
  assert.equal(updated.groups[0].redundantBytes, 0)
  const report = await duplicateReport(butler, finished.id)
  assert.equal(report.totalPaths, 2)
  assert.equal(report.totalRedundantBytes, 0)
  assert.equal(report.failed, 1)
  assert.equal(report.scanPartial, false)
})

test('单组多页路径共享完整查重汇总，模型工具契约不变', async (t) => {
  const { rootPath, butler } = await fixture(t)
  const root = butler.authorize(rootPath, 6, [], true)
  for (let i = 0; i < 28; i++) await writeFile(join(rootPath, i + '.txt'), 'abc')
  const finished = await scan(butler, root)
  const report = await duplicateReport(butler, finished.id)
  assert.equal(report.groups[0].paths.length, 25)
  const rest = butler.duplicatePage('web', report.jobId, 0, 25, report.groups[0].id, 25)
  assert.equal(rest.groups[0].paths.length, 3)
  for (const page of [report, rest]) {
    assert.equal(page.totalPaths, 28)
    assert.equal(page.totalRedundantBytes, 81)
  }
  const tool = toolsFor(butler).find((tool) => tool.name === 'smart_file_duplicates')
  const { data } = await tool.execute({ scanId: finished.id }, { signal: new AbortController().signal })
  assert.deepEqual(Object.keys(data).sort(), ['failed', 'groupCount', 'groups', 'warnings'])
})

test('SQLite 重启后保留目录、索引、规则和有效计划，过期计划不可读取', async (t) => {
  const { rootPath, config, butler } = await fixture(t, { planTtlSeconds: 1 })
  const root = butler.authorize(rootPath)
  await writeFile(join(rootPath, 'sample.txt'), 'persistent')
  const finished = await scan(butler, root, { computeHash: true })
  const plan = await butler.createPlan(finished.id)
  await butler.close()
  const restored = new Butler(config)
  t.after(() => restored.close())
  assert.equal(restored.roots()[0].id, root.id)
  assert.match(restored.status(finished.id, false, 0, 1).entries[0].sha256, /^[a-f\d]{64}$/)
  assert.equal(restored.plan(plan.id).digest, plan.digest)
  assert.equal(restored.search(finished.id, { extension: 'txt' }).total, 1)
  await setTimeout(1050)
  assert.throws(() => restored.plan(plan.id), { code: 'SFB_PLAN_EXPIRED' })
})

test('扫描隔离权限错误，并继续读取其他文件', { skip: process.getuid?.() === 0 }, async (t) => {
  const { rootPath, butler } = await fixture(t)
  const restricted = join(rootPath, 'restricted.txt')
  await writeFile(restricted, 'blocked')
  await chmod(restricted, 0o000)
  await writeFile(join(rootPath, 'ok.txt'), 'readable')
  const root = butler.authorize(rootPath, 6, [], true)
  const result = await scan(butler, root)
  assert.equal(result.status, 'partial')
  assert.equal(result.files, 1)
  assert.deepEqual(result.warnings, [{ path: 'restricted.txt', code: 'SFB_PERMISSION_DENIED' }])
  const tool = toolsFor(butler).find((tool) => tool.name === 'smart_file_scan_status')
  const status = async () => (await tool.execute({ scanId: result.id }, { signal: new AbortController().signal })).data
  assert.deepEqual((await status()).warnings, result.warnings)
  assert.equal((await status()).failed, 1)
  const { DatabaseSync } = await import('node:sqlite')
  const { pathKey } = await import('../dist/store.js')
  const db = new DatabaseSync(join(butler.config.stateDir, 'butler.sqlite3'))
  try { db.prepare('INSERT INTO private_names VALUES (?, ?)').run(pathKey(restricted), '') }
  finally { db.close() }
  assert.deepEqual((await status()).warnings, [])
  assert.equal((await status()).failed, 0)
})

test('计划校验不同层级的路径和大小写等效的目录名', async (t) => {
  const { rootPath, butler } = await fixture(t)
  const root = butler.authorize(rootPath)
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(rootPath, name), name)
  const result = await scan(butler, root)
  butler.setRules([
    { id: 'a', name: 'A', when: { nameGlob: 'a.txt' }, action: { directory: 'Reports' } },
    { id: 'b', name: 'B', when: { nameGlob: 'b.txt' }, action: { directory: 'reports' } },
    { id: 'c', name: 'C', when: { nameGlob: 'c.txt' }, action: { directory: 'Reports/a.txt' } },
  ])
  const plan = await butler.createPlan(result.id)
  assert.equal(plan.operations[0].target, 'Reports/a.txt')
  assert.equal(plan.operations[1].conflict, 'SFB_TARGET_EXISTS')
  assert.equal(plan.operations[2].conflict, 'SFB_TARGET_EXISTS')
})

test('双窗口保存防止旧授权复活，权限调整保留封存扫描，无变化保留计划', async (t) => {
  const { config, butler, rootPath } = await fixture(t)
  await writeFile(join(rootPath, '合同.txt'), 'hello')
  const root = butler.authorize(rootPath, 6, [], true, true, 2)
  const other = new Butler(config)
  t.after(() => other.close())
  const run = await scan(butler, root)
  const before = butler.search(run.id, {})
  const plan = await butler.createPlan(run.id, { scope: before.scope })
  assert.equal(butler.updateRoot(root.id, { expectedRevision: root.revision, maxDepth: 6 }).revision, root.revision)
  assert.equal(butler.plan(plan.id).digest, plan.digest)
  const updated = other.updateRoot(root.id, { expectedRevision: root.revision, allowWrite: false, aiPrivacy: 1 })
  for (const expectedRevision of [root.revision, undefined]) {
    assert.throws(() => butler.updateRoot(root.id, { expectedRevision, maxDepth: 3, shareMetadata: true }), { code: 'SFB_ROOT_STALE' })
  }
  assert.deepEqual(butler.roots(true), [])
  assert.equal(butler.search(run.id, {}).total, 1)
  await assert.rejects(butler.createPlan(run.id, { scope: before.scope }), { code: 'SFB_SCOPE_CHANGED' })
  assert.throws(() => butler.plan(plan.id), { code: 'SFB_PLAN_NOT_FOUND' })
  butler.updateRoot(root.id, { expectedRevision: updated.revision, maxDepth: 3 })
  assert.throws(() => butler.search(run.id, {}), { code: 'SFB_SCAN_NOT_FOUND' })
})

test('范围覆盖所有匹配页、按序号生成并阻止扩张，模型统计仅含已选项', async (t) => {
  const { butler, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath, 6, [], true)
  for (let n = 0; n < 120; n++) await writeFile(join(rootPath, (n < 31 ? '合同' : '其他') + n + '.txt'), 'data')
  const run = await scan(butler, root)
  const search = butler.search(run.id, { name: '合同', extension: '.TXT', offset: 25 })
  await assert.rejects(butler.createPlan(run.id, { scope: search.scope, extension: 'pdf' }), { code: 'SFB_PLAN_EMPTY' })
  const equivalent = await butler.createPlan(run.id, { scope: search.scope, extension: '.TXT' })
  assert.equal(equivalent.operations.length, 31)
  assert.equal(search.total, 31)
  assert.equal(search.files.length, 6)
  const plan = await butler.createPlan(run.id, { scope: search.scope, renameTemplate: 'a{seq}' })
  assert.equal(plan.operations.length, 31)
  assert.equal(plan.operations[0].target, '文档/a001.txt')
  assert.ok(plan.operations.every((op) => op.source.includes('合同')))
  const edited = butler.operations.edit(plan.id, plan.digest, [{ id: plan.operations[0].id, selected: false }])
  assert.throws(() => butler.operations.edit(plan.id, plan.digest, [{ id: plan.operations[1].id, selected: false }]),
    { code: 'SFB_PLAN_MISMATCH' })
  const tool = toolsFor(butler).find((tool) => tool.name === 'smart_file_plan_detail')
  const { data } = await tool.execute({ planId: plan.id }, { signal: new AbortController().signal })
  assert.equal(data.moves, 30)
  assert.equal(data.unselectedCount, 1)
  assert.equal(data.selectedCount, edited.operationCount)
  assert.equal(butler.operations.selectAll(plan.id, edited.digest, true).operationCount, 31)
  await assert.rejects(butler.createPlan(run.id, { scope: { ...search.scope, filters: {} } }), { code: 'SFB_SCOPE_CHANGED' })
  await assert.rejects(butler.createPlan(run.id, { scope: butler.search(run.id, { name: 'none' }).scope }), { code: 'SFB_PLAN_EMPTY' })
})

test('规则版本阻止旧页面或无版本覆盖，允许负毫秒', async (t) => {
  const { butler, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath)
  await writeFile(join(rootPath, 'a.txt'), 'input')
  const run = await scan(butler, root)
  const rule = { id: 'first', name: 'test', priority: 1, when: { modifiedAfter: -100 }, action: { skip: true } }
  const original = butler.ruleSettings()
  butler.setRules([rule], original.rulesRevision)
  const plan = await butler.createPlan(run.id)
  assert.equal(plan.ruleVersion, butler.ruleSettings().rulesRevision)
  for (const expected of [undefined, original.rulesRevision]) {
    assert.throws(() => butler.setRules([], expected), { code: 'SFB_RULES_STALE' })
  }
  assert.equal(butler.rules().length, 1)
})

test('125 组查重分页不重算、会话隔离、取消、过期与权限失效', async (t) => {
  const { Guard } = await import('../dist/guard.js')
  const { butler, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath)
  for (let i = 0; i < 125; i++) {
    for (const name of ['a','b']) await writeFile(join(rootPath, name + i + '.txt'), String(i))
  }
  const run = await scan(butler, root)
  const hash = t.mock.method(Guard.prototype, 'hash')
  const start = () => butler.startDuplicates('a', run.id).jobId
  const cancelled = start()
  assert.equal(start(), cancelled)
  assert.equal(butler.duplicateStatus('a', cancelled, true).status, 'cancelled')
  const replacement = start()
  assert.notEqual(replacement, cancelled)
  butler.duplicateStatus('a', replacement, true)
  await setTimeout(10)
  assert.equal(hash.mock.callCount(), 0)
  const id = start()
  const done = async (job) => {
    for (let i = 0; i < 300; i++) {
      const status = butler.duplicateStatus('a', job)
      if (status.status === 'completed' || status.status === 'partial') return status
      await setTimeout(10)
    }
    assert.fail('查重超时')
  }
  assert.equal((await done(id)).groupCount, 125)
  assert.throws(() => butler.duplicatePage('b', id, 0, 25), { code: 'SFB_DUPLICATES_EXPIRED' })
  const groups = new Set()
  for (let offset = 0; offset < 125; offset += 25) {
    const page = butler.duplicatePage('a', id, offset, 25)
    assert.equal(page.totalPaths, 250)
    assert.equal(page.totalRedundantBytes, 10 + 90 * 2 + 25 * 3)
    for (const group of page.groups) groups.add(group.id)
  }
  assert.equal(groups.size, 125)
  assert.equal(hash.mock.callCount(), 250)
  const future = Date.now() + 1_800_001
  const clock = t.mock.method(Date, 'now', () => future)
  assert.throws(() => butler.duplicatePage('a', id, 0, 25), { code: 'SFB_DUPLICATES_EXPIRED' })
  clock.mock.restore()
  await writeFile(join(rootPath, 'a0.txt'), 'changed')
  const partial = start()
  assert.equal((await done(partial)).status, 'partial')
  assert.equal(butler.duplicatePage('a', partial, 0, 25).groupCount, 124)
  butler.updateRoot(root.id, { expectedRevision: root.revision, allowWrite: true })
  assert.throws(() => butler.duplicateStatus('a', partial), { code: 'SFB_DUPLICATES_EXPIRED' })
})

test('哈希槽排队时取消不打开文件，下一任务仍能获得槽', async (t) => {
  const { Guard } = await import('../dist/guard.js')
  const { butler, rootPath, config } = await fixture(t)
  const root = butler.authorize(rootPath)
  await writeFile(join(rootPath, 'a.txt'), 'abc')
  const run = await scan(butler, root)
  const file = butler.search(run.id, {}).files[0]
  const guard = new Guard(config.stateDir)
  const open = t.mock.method(guard, 'open')
  const hash = (signal) => guard.hash(root, file, signal, () => {})
  const active = [hash(), hash()]
  const stop = new AbortController()
  const queued = hash(stop.signal)
  stop.abort()
  await assert.rejects(queued, { name: 'AbortError' })
  await Promise.all([...active, hash()])
  assert.equal(open.mock.callCount(), 3)
})

test('隐私标记按身份跨根生效，先过滤再分页、统计和查重', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { butler, config, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath, 6, [], true)
  await mkdir(join(rootPath, 'a'))
  for (const file of ['a/protected.txt', 'b.txt', 'c.txt']) await writeFile(join(rootPath, file), 'same data')
  await link(join(rootPath, 'a/protected.txt'), join(rootPath, 'alias.txt'))
  const run = await scan(butler, root)
  const before = butler.search(run.id, { name: 'b.txt' }, true)
  const item = butler.search(run.id, { name: 'protected' }).files[0]
  const db = new DatabaseSync(join(config.stateDir, 'butler.sqlite3'))
  t.after(() => db.close())
  const save = db.prepare('INSERT INTO private_names (path,identity) VALUES (?,?)')
  save.run(join(rootPath, 'a').normalize('NFC').toLowerCase(), '')
  save.run('different-path', item.identity)
  await assert.rejects(butler.createPlan(run.id, { scope: before.scope }, true), { code: 'SFB_SCOPE_CHANGED' })
  const status = butler.status(run.id, true, 0, 1)
  assert.equal(status.files, 2)
  assert.equal(status.entries[0].name, 'b.txt')
  assert.equal(butler.classifications(run.id, 0, 1, true).total, 2)
  const results = await butler.duplicates(run.id, 0, 10, true)
  assert.equal(results.groupCount, 1)
  assert.deepEqual(results.groups[0].paths, ['b.txt', 'c.txt'])
  assert.equal(results.groups[0].redundantBytes, 9)
  const pending = butler.duplicates(run.id, 0, 10, true)
  save.run(join(rootPath, 'b.txt').normalize('NFC').toLowerCase(), '')
  await assert.rejects(pending, { code: 'SFB_SCOPE_CHANGED' })
  assert.equal((await butler.duplicates(run.id, 0, 10, true)).groupCount, 0)
})

test('文件占用目标父路径按目标冲突报告', async (t) => {
  const { rootPath, butler } = await fixture(t)
  for (const name of ['文档', 'a.txt']) await writeFile(join(rootPath, name), name)
  const result = await scan(butler, butler.authorize(rootPath))
  const plan = await butler.createPlan(result.id)
  assert.equal(plan.operations.find((op) => op.source === 'a.txt').conflict, 'SFB_TARGET_EXISTS')
})

test('配置及命令行参数错误返回结构化错误', async (t) => {
  const { spawnSync } = await import('node:child_process')
  const { config } = await fixture(t)
  assert.throws(() => settings({ maxDepth: -1 }), { code: 'SFB_INVALID_CONFIG' })
  for (const args of [['--unknown'], ['search', 'id', '--modified-after', ''], ['search', 'id', '--modified-before', '1e2']]) {
    const result = spawnSync(process.execPath, ['--no-warnings', 'dist/cli.js', '--state-dir', config.stateDir, ...args],
      { cwd: resolvedPath, encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.equal(JSON.parse(result.stderr).error.code, 'SFB_INVALID_ARGUMENT')
  }
})

test('模型对根级错误和超过告警上限的失败给出计数', async (t) => {
  const { Guard } = await import('../dist/guard.js')
  const { butler, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath, 6, [], true)
  t.mock.method(Guard.prototype, 'list', () => Array.from({ length: 120 }, () => ['', 'error']))
  const result = await scan(butler, root)
  const view = butler.status(result.id, true)
  assert.equal(view.failed, 120)
  assert.equal(view.warnings.length, 100)
  assert.deepEqual(view.warnings[0], { path: '', code: 'SFB_ENTRY_UNREADABLE' })
  assert.equal(view.warningOverflow, undefined)
})

test('查重隔离预览跳过建议保留项与硬链接，导出与隔离均按会话隔离', async (t) => {
  const { butler, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath, 6, [], true)
  await writeFile(join(rootPath, 'a.txt'), 'dup-body')
  await writeFile(join(rootPath, 'b.txt'), 'dup-body')
  await link(join(rootPath, 'a.txt'), join(rootPath, 'z-hard.txt'))
  const run = await scan(butler, root)
  const report = await duplicateReport(butler, run.id)
  const exported = butler.duplicateExport('web', report.jobId)
  assert.equal(exported.groupCount, 1)
  assert.equal(exported.totalPaths, 3)
  assert.equal(exported.totalRedundantBytes, 8)
  assert.throws(() => butler.duplicateExport('other', report.jobId), { code: 'SFB_DUPLICATES_EXPIRED' })
  await assert.rejects(butler.duplicateQuarantinePlan('other', report.jobId), { code: 'SFB_DUPLICATES_EXPIRED' })
  const plan = await butler.duplicateQuarantinePlan('web', report.jobId, report.groups[0].id)
  assert.equal(plan.duplicateQuarantine, true)
  assert.equal(plan.operations.length, 2)
  const hard = plan.operations.find((op) => op.source === 'z-hard.txt')
  const copy = plan.operations.find((op) => op.source === 'b.txt')
  assert.equal(hard.conflict, 'SFB_HARDLINK_READ_ONLY')
  assert.equal(hard.selected, false)
  assert.equal(copy.target, '_待核对重复/b.txt')
  assert.equal(copy.selected, true)
  assert.equal(copy.type, 'MOVE')
  const toggled = butler.operations.selectAll(plan.id, plan.digest, false)
  assert.equal(toggled.operationCount, 0)
  // Editing target on quarantine plan is forbidden; empty/invalid groupId rejected
  assert.throws(() => butler.operations.edit(plan.id, toggled.digest, [{ id: copy.id, selected: true, target: '归档/b.txt' }]),
    { code: 'SFB_INVALID_ARGUMENT' })
  await assert.rejects(butler.duplicateQuarantinePlan('web', report.jobId, ''), { code: 'SFB_INVALID_ARGUMENT' })
  await assert.rejects(butler.duplicateQuarantinePlan('web', report.jobId, 'not-hex'), { code: 'SFB_INVALID_ARGUMENT' })
  await assert.rejects(butler.duplicateQuarantinePlan('web', report.jobId, '0'.repeat(24)), { code: 'SFB_PLAN_EMPTY' })
  // If keep file is removed/modified before preview generation, candidate is skipped with SFB_FILE_CHANGED
  await rm(join(rootPath, 'a.txt'))
  const brokenKeepPlan = await butler.duplicateQuarantinePlan('web', report.jobId, report.groups[0].id)
  assert.equal(brokenKeepPlan.operationCount, 0)
  assert.ok(brokenKeepPlan.operations.every((op) => op.conflict === 'SFB_FILE_CHANGED' && !op.selected))
  // Hardlink-only group produces 0 selectable operations
  const hlDir = await mkdtemp(join(resolvedPath, '.sfb-hl-'))
  t.after(() => rm(hlDir, { recursive: true, force: true }))
  await writeFile(join(hlDir, 'orig.txt'), 'same')
  await link(join(hlDir, 'orig.txt'), join(hlDir, 'alias.txt'))
  const hlRoot = butler.authorize(hlDir, 6, [], false)
  const hlScan = await scan(butler, hlRoot)
  const hlReport = await duplicateReport(butler, hlScan.id)
  const hlPlan = await butler.duplicateQuarantinePlan('web', hlReport.jobId)
  assert.equal(hlPlan.operationCount, 0)
  assert.equal(hlPlan.operations[0].conflict, 'SFB_HARDLINK_READ_ONLY')
  butler.updateRoot(root.id, { expectedRevision: root.revision, allowWrite: true })
  assert.throws(() => butler.duplicateExport('web', report.jobId), { code: 'SFB_DUPLICATES_EXPIRED' })
})

test('规则试算只读统计命中、样例与同优先级冲突', async (t) => {
  const { butler, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath)
  const empty = butler.previewRule(root.id, {
    id: 'r1', name: '发票', priority: 10, enabled: true, when: { extensions: ['pdf'] }, action: { directory: '财务' },
  })
  assert.equal(empty.hasScan, false)
  for (let i = 0; i < 12; i++) await writeFile(join(rootPath, `invoice-${i}.pdf`), '%PDF-1.7')
  await writeFile(join(rootPath, 'note.txt'), 'hello')
  await scan(butler, root)
  const { rulesRevision } = butler.ruleSettings()
  butler.setRules([
    { id: 'existing', name: '旧发票规则', priority: 10, enabled: true, when: { extensions: ['pdf'] }, action: { directory: '旧目录' } },
    { id: 'same-action', name: '等价动作规则', priority: 10, enabled: true, when: { extensions: ['pdf'] }, action: { directory: '财务/发票', skip: false } },
  ], rulesRevision)
  const trial = butler.previewRule(root.id, {
    id: 'r1', name: '新发票规则', priority: 10, enabled: true, when: { extensions: ['pdf'] }, action: { directory: '财务/发票' },
  })
  assert.equal(trial.hasScan, true)
  assert.equal(trial.totalFiles, 13)
  assert.equal(trial.matchedCount, 12)
  assert.equal(trial.samples.length, 10)
  assert.deepEqual(trial.conflicts, [{ ruleName: '旧发票规则', count: 12 }])
  assert.equal(butler.rules().length, 2)
  // Higher-priority rule shadows same-priority conflict
  const rev2 = butler.ruleSettings().rulesRevision
  butler.setRules([
    ...butler.rules(),
    { id: 'top', name: '高优先级总规则', priority: 20, enabled: true, when: { extensions: ['pdf'] }, action: { directory: '高优' } },
  ], rev2)
  const shadowed = butler.previewRule(root.id, {
    id: 'r1', name: '新发票规则', priority: 10, enabled: true, when: { extensions: ['pdf'] }, action: { directory: '财务/发票' },
  })
  assert.equal(shadowed.matchedCount, 12)
  assert.deepEqual(shadowed.conflicts, [])
  const disabled = butler.previewRule(root.id, {
    id: 'r2', name: '停用规则', priority: 10, enabled: false, when: { extensions: ['pdf'] }, action: { directory: '财务' },
  })
  assert.equal(disabled.matchedCount, 0)
})

test('规则试算与正式预览对 skip:false 与键序使用一致的动作等价判定', async (t) => {
  const { butler, rootPath } = await fixture(t)
  await writeFile(join(rootPath, 'a.txt'), 'hello')
  const root = butler.authorize(rootPath)
  const finished = await scan(butler, root)
  const { rulesRevision } = butler.ruleSettings()
  const baseRule = { id: 'r1', name: '规则一', priority: 10, enabled: true, when: { extensions: ['txt'] }, action: { directory: 'docs', category: '文档' } }
  const equivRule = { id: 'r2', name: '规则二', priority: 10, enabled: true, when: { extensions: ['txt'] }, action: { category: '文档', skip: false, directory: 'docs' } }
  butler.setRules([baseRule], rulesRevision)
  const trialOk = butler.previewRule(root.id, equivRule)
  assert.equal(trialOk.matchedCount, 1)
  assert.deepEqual(trialOk.conflicts, [])
  butler.setRules([baseRule, equivRule], butler.ruleSettings().rulesRevision)
  const scope = butler.search(finished.id, {}).scope
  const planOk = await butler.createPlan(finished.id, { scope })
  assert.equal(planOk.operationCount, 1)
  assert.equal(planOk.operations[0].conflict, undefined)
  assert.equal(planOk.operations[0].type, 'MOVE')
  assert.equal(planOk.operations[0].target, 'docs/a.txt')

  // Truly different same-priority action must report conflict in BOTH trial and plan
  const diffRule = { id: 'r3', name: '冲突规则', priority: 10, enabled: true, when: { extensions: ['txt'] }, action: { directory: 'other' } }
  const trialConflict = butler.previewRule(root.id, diffRule)
  assert.equal(trialConflict.matchedCount, 1)
  assert.deepEqual(trialConflict.conflicts.map((c) => c.ruleName).sort(), ['规则一', '规则二'])
  butler.setRules([baseRule, diffRule], butler.ruleSettings().rulesRevision)
  const planConflict = await butler.createPlan(finished.id, { scope })
  assert.equal(planConflict.operationCount, 0)
  assert.equal(planConflict.operations[0].type, 'SKIP')
  assert.equal(planConflict.operations[0].conflict, 'SFB_RULE_CONFLICT')
})

test('历史按整理/撤销筛选且概览返回最近 5 条记录', async (t) => {
  const { butler, rootPath } = await fixture(t)
  const root = butler.authorize(rootPath)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(butler.config.stateDir, 'butler.sqlite3'))
  t.after(() => db.close())
  const insert = db.prepare('INSERT INTO batches (id, plan_id, root_id, started_at, data) VALUES (?, ?, ?, ?, ?)')
  for (let i = 0; i < 6; i++) {
    const id = `batch-${i}`
    const kind = i % 2 === 0 ? 'organize' : 'undo'
    insert.run(id, `plan-${i}`, root.id, 1000 + i, JSON.stringify({
      id, rootId: root.id, rootPath, planId: `plan-${i}`, kind, status: 'completed',
      startedAt: 1000 + i, finishedAt: 1000 + i, operationCount: 1, successCount: 1, failedCount: 0, skippedCount: 0, recoveryCount: 0,
    }))
  }
  assert.equal(butler.overview(root.id).history.length, 5)
  assert.equal(butler.history(0, 25, root.id, false, 'organize').length, 3)
  assert.equal(butler.history(0, 25, root.id, false, 'undo').length, 3)
  assert.ok(butler.history(0, 25, root.id, false, 'undo').every((b) => b.kind === 'undo'))
})
