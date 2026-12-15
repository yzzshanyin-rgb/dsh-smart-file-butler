import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { constants, closeSync, fstatSync, openSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { canMove, fingerprint, identity } from '../dist/guard.js'
import { resolvedPath } from './fixture.mjs'

const options = { skip: process.env.SFB_TEST_WRITES !== '1' || !canMove(), timeout: 10_000 }

async function runRace(t, operation, sourceMarker, destination, concurrentChange) {
  const work = await mkdtemp(join(resolvedPath, '.sfb-test-race-'))
  const root = join(work, 'root')
  const outside = join(work, 'outside')
  await Promise.all([mkdir(root), mkdir(outside)])
  await mkdir(join(root, 'target'))
  await writeFile(join(root, 'source.txt'), 'original')
  const nativeSource = await readFile(join(resolvedPath, 'native/move-darwin.c'), 'utf8')
  assert.ok(nativeSource.includes(sourceMarker))
  const modified = nativeSource.replace(sourceMarker, `{
    char go;
    if (write(1, "ready", 5) != 5 || read(0, &go, 1) != 1) return DENIED;
  }
  ${sourceMarker}`)
  const source = join(work, 'race.c')
  const binary = join(work, 'race')
  await writeFile(source, modified)
  const compiled = spawnSync(process.env.CC || 'cc', ['-Wno-deprecated-declarations', source, '-framework', 'CoreFoundation', '-o', binary], { encoding: 'utf8' })
  assert.equal(compiled.status, 0, compiled.stderr || compiled.error?.message)
  const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY)
  const sourceFd = openSync(join(root, 'source.txt'), constants.O_RDONLY)
  const child = spawn(binary, [root, 'source.txt', destination, fingerprint(fstatSync(sourceFd, { bigint: true })), '',
    identity(statSync(join(root, 'target'), { bigint: true })) + (destination.includes('/new/') ? ',-' : '')],
    { stdio: ['pipe', 'pipe', 'inherit', rootFd, sourceFd] })
  closeSync(sourceFd)
  closeSync(rootFd)
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await exited
    await rm(work, { recursive: true, force: true })
  })
  const first = await Promise.race([once(child.stdout, 'data').then(([data]) => data.toString()), exited.then(([status]) => status)])
  assert.equal(first, 'ready', operation)
  await concurrentChange(root, outside)
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  const closed = once(child, 'close')
  child.stdin.end('y')
  const [status] = await exited
  await closed
  return { status, root, outside, output: output.trim() }
}

test('最终系统调用禁止覆盖在预检之后出现的目标', options, async (t) => {
  const { status, root } = await runRace(t, 'no replace', 'const unsigned int flags', 'target/source.txt', (root) =>
    writeFile(join(root, 'target/source.txt'), 'existing'))
  assert.equal(status, 2)
  assert.equal(await readFile(join(root, 'target/source.txt'), 'utf8'), 'existing')
  assert.equal(await readFile(join(root, 'source.txt'), 'utf8'), 'original')
})

test('最终系统调用拒绝在预检后被替换为链接的父目录', options, async (t) => {
  const { status, root, outside } = await runRace(t, 'rename beneath', 'const unsigned int flags', 'target/source.txt', async (root, outside) => {
    const moved = join(outside, 'renamed')
    await rename(join(root, 'target'), moved)
    await symlink(moved, join(root, 'target'))
  })
  assert.notEqual(status, 0)
  await assert.rejects(readFile(join(outside, 'renamed/source.txt')), { code: 'ENOENT' })
  assert.equal(await readFile(join(root, 'source.txt'), 'utf8'), 'original')
})

test('父目录已经打开但被移出后，系统沙箱阻止在授权根外建立子目录', options, async (t) => {
  const { status, root, outside } = await runRace(t, 'mkdir fence', 'const int made = mkdirat', 'target/new/source.txt', (root, outside) =>
    rename(join(root, 'target'), join(outside, 'renamed')))
  assert.notEqual(status, 0)
  await assert.rejects(readFile(join(outside, 'renamed/new')), { code: 'ENOENT' })
  assert.equal(await readFile(join(root, 'source.txt'), 'utf8'), 'original')
})

test('后置复核失败返回独立的待核实退出码', options, async (t) => {
  const { status, root } = await runRace(t, 'uncertain result', 'const int committed = openat', 'target/source.txt', (root) =>
    rename(join(root, 'target/source.txt'), join(root, 'target/review.txt')))
  assert.equal(status, 6)
  assert.equal(await readFile(join(root, 'target/review.txt'), 'utf8'), 'original')
})

test('源在复核前变化时不会创建目标目录', options, async (t) => {
  const { status, root } = await runRace(t, 'source changed', 'const int pinned = openat', 'target/new/source.txt',
    (root) => writeFile(join(root, 'source.txt'), 'changed'))
  assert.equal(status, 1)
  await assert.rejects(readFile(join(root, 'target/new')), { code: 'ENOENT' })
})

test('建目录后目标被抢占，助手返回已核验的父目录身份', options, async (t) => {
  const { status, root, output } = await runRace(t, 'collision', 'const unsigned int flags', 'target/new/source.txt',
    (root) => writeFile(join(root, 'target/new/source.txt'), 'existing'))
  assert.equal(status, 2)
  assert.equal(output, ['target', 'target/new'].map((path) => identity(statSync(join(root, path), { bigint: true }))).join(','))
})
