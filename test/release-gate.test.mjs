import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { verifyBuild, verifyPackageDirectory, verifyTarball } from '../scripts/verify-release.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

function fakeMachO(cpuType, fileType) {
  const buf = Buffer.alloc(64)
  buf.writeUInt32LE(0xfeedfacf, 0)
  buf.writeUInt32LE(cpuType, 4)
  buf.writeUInt32LE(fileType, 12)
  return buf
}

async function makePackageTree(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sfb-gate-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pkg = join(dir, 'package')
  await mkdir(join(pkg, 'dist', 'ui'), { recursive: true })
  await mkdir(join(pkg, 'dist', 'native'), { recursive: true })
  await writeFile(join(pkg, 'package.json'), JSON.stringify({
    name: 'dsh-smart-file-butler',
    version: '1.2.2',
    bin: { 'smart-file-butler': 'dist/cli.js' },
    os: opts.os ?? ['darwin'],
    cpu: opts.cpu ?? ['arm64'],
  }))
  await writeFile(join(pkg, 'cordis.patch.yml'), 'plugins: {}\n')
  await writeFile(join(pkg, 'dist', 'index.js'), 'export {}\n')
  await writeFile(join(pkg, 'dist', 'web.js'), 'export {}\n')
  await writeFile(join(pkg, 'dist', 'cli.js'), opts.cliContent ?? '#!/usr/bin/env node\nconsole.log("ok")\n')
  await chmod(join(pkg, 'dist', 'cli.js'), opts.cliMode ?? 0o755)
  for (const name of ['index.html', 'app.js', 'style.css', 'entry.css']) {
    await writeFile(join(pkg, 'dist', 'ui', name), '')
  }
  if (!opts.skipNative) {
    const movePath = join(pkg, 'dist', 'native', 'move-darwin-arm64')
    await writeFile(movePath, opts.moveBytes ?? fakeMachO(0x0100000c, 2))
    await chmod(movePath, opts.moveMode ?? 0o755)
    await writeFile(join(pkg, 'dist', 'native', 'path-darwin-arm64.node'), opts.addonBytes ?? fakeMachO(0x0100000c, 8))
  }
  for (const [name, content] of Object.entries(opts.extraNative ?? {})) {
    await writeFile(join(pkg, 'dist', 'native', name), content)
  }
  for (const [name, content] of Object.entries(opts.extraFiles ?? {})) {
    await writeFile(join(pkg, name), content)
  }
  return { dir, pkg }
}

function packTree(dir, tgzPath) {
  const res = spawnSync('tar', ['-czf', tgzPath, '-C', dir, 'package'], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr || res.stdout)
}

test('发布门禁：拒绝非 macOS ARM64 平台打包，接受本机已构建的 darwin/arm64 产物', () => {
  assert.throws(() => verifyBuild({ root: repoRoot, platform: 'linux', arch: 'x64' }), /darwin\/arm64/)
  assert.throws(() => verifyBuild({ root: repoRoot, platform: 'darwin', arch: 'x64' }), /darwin\/arm64/)
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const verified = verifyBuild({ root: repoRoot })
    assert.equal(verified.ok, true)
    assert.deepEqual(verified.nativeFiles, ['move-darwin-arm64', 'path-darwin-arm64.node'])
  }
})

test('发布门禁：tarball 校验通过合法 macOS ARM64 产物，拒绝 Linux/错误架构/缺权限/杂项文件', async (t) => {
  const valid = await makePackageTree(t)
  const validTgz = join(valid.dir, 'valid.tgz')
  packTree(valid.dir, validTgz)
  const ok = verifyTarball(validTgz)
  assert.equal(ok.ok, true)
  assert.equal(ok.mode, 'tarball')
  assert.equal(ok.sha256.length, 64)
  assert.deepEqual(ok.nativeFiles, ['move-darwin-arm64', 'path-darwin-arm64.node'])

  // Linux x64 build: only path-linux-x64.node
  const linuxTree = await makePackageTree(t, { skipNative: true, extraNative: { 'path-linux-x64.node': Buffer.from('\x7fELF' + '0'.repeat(60)) } })
  assert.throws(() => verifyPackageDirectory(linuxTree.pkg), /dist\/native 产物不匹配/)

  // Extra foreign binary alongside darwin-arm64
  const mixedTree = await makePackageTree(t, { extraNative: { 'path-linux-x64.node': Buffer.from('\x7fELF' + '0'.repeat(60)) } })
  assert.throws(() => verifyPackageDirectory(mixedTree.pkg), /dist\/native 产物不匹配/)

  // Wrong CPU arch (x86_64 Mach-O)
  const x64Tree = await makePackageTree(t, { moveBytes: fakeMachO(0x01000007, 2) })
  assert.throws(() => verifyPackageDirectory(x64Tree.pkg), /CPU 架构不是 ARM64/)

  // Non-Mach-O (ELF disguised as darwin-arm64)
  const elfTree = await makePackageTree(t, { addonBytes: Buffer.from('\x7fELF' + '0'.repeat(60)) })
  assert.throws(() => verifyPackageDirectory(elfTree.pkg), /不是 64 位 Mach-O/)

  // Missing executable permission on CLI or move helper
  const noCliExec = await makePackageTree(t, { cliMode: 0o644 })
  assert.throws(() => verifyPackageDirectory(noCliExec.pkg), /dist\/cli\.js 缺少可执行权限/)
  const noMoveExec = await makePackageTree(t, { moveMode: 0o644 })
  assert.throws(() => verifyPackageDirectory(noMoveExec.pkg), /move-darwin-arm64 缺少可执行权限/)

  // Forbidden stray file in tarball
  const junk = await makePackageTree(t, { extraFiles: { '.DS_Store': 'junk' } })
  const junkTgz = join(junk.dir, 'junk.tgz')
  packTree(junk.dir, junkTgz)
  assert.throws(() => verifyTarball(junkTgz), /禁止发布的杂项文件/)
})
