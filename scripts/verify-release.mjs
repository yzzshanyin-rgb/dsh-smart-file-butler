import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const EXPECTED_OS = ['darwin']
const EXPECTED_CPU = ['arm64']
const EXPECTED_NATIVE = ['move-darwin-arm64', 'path-darwin-arm64.node']
const EXPECTED_FILES = [
  'cordis.patch.yml',
  'dist/index.js',
  'dist/cli.js',
  'dist/web.js',
  'dist/ui/index.html',
  'dist/ui/app.js',
  'dist/ui/style.css',
  'dist/ui/entry.css',
]
const FORBIDDEN_ENTRIES = new Set(['.DS_Store', 'AUDIT_REPORT.md'])

const MH_MAGIC_64 = 0xfeedfacf
const CPU_TYPE_ARM64 = 0x0100000c
const MH_EXECUTE = 2
const MH_BUNDLE = 8

function fail(message) {
  throw new Error(`发布门禁校验失败：${message}`)
}

export function assertMachOArm64(filePath, expectedFileType, label) {
  const bytes = readFileSync(filePath)
  if (bytes.length < 32) fail(`${label} 体积异常（${bytes.length} 字节），不是有效的 Mach-O ARM64 二进制。`)
  const magic = bytes.readUInt32LE(0)
  const cpuType = bytes.readUInt32LE(4)
  const fileType = bytes.readUInt32LE(12)
  if (magic !== MH_MAGIC_64) {
    fail(`${label} 不是 64 位 Mach-O 产物（magic=0x${magic.toString(16)}）。`)
  }
  if (cpuType !== CPU_TYPE_ARM64) {
    fail(`${label} CPU 架构不是 ARM64（cputype=0x${cpuType.toString(16)}）。`)
  }
  if (fileType !== expectedFileType) {
    fail(`${label} Mach-O 类型不符（期望 ${expectedFileType}，实际 ${fileType}）。`)
  }
}

export function verifyPackageDirectory(rootDir) {
  const manifestPath = join(rootDir, 'package.json')
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    fail(`无法读取 package.json：${error.message}`)
  }
  if (JSON.stringify(manifest.os) !== JSON.stringify(EXPECTED_OS) ||
      JSON.stringify(manifest.cpu) !== JSON.stringify(EXPECTED_CPU)) {
    fail(`package.json 声明平台须为 darwin/arm64，当前为 ${JSON.stringify({ os: manifest.os, cpu: manifest.cpu })}。`)
  }
  if (manifest.bin?.['smart-file-butler'] !== 'dist/cli.js') {
    fail(`package.json bin.smart-file-butler 须为 dist/cli.js，当前为 ${JSON.stringify(manifest.bin)}。`)
  }
  for (const rel of EXPECTED_FILES) {
    const full = join(rootDir, rel)
    let st
    try { st = statSync(full) } catch { fail(`缺少必需发布文件：${rel}`) }
    if (!st.isFile()) fail(`必需发布项不是普通文件：${rel}`)
  }

  const cliPath = join(rootDir, 'dist', 'cli.js')
  const cliStat = statSync(cliPath)
  if ((cliStat.mode & 0o111) === 0) fail(`dist/cli.js 缺少可执行权限（mode=0o${(cliStat.mode & 0o777).toString(8)}）。`)
  const cliHead = readFileSync(cliPath, 'utf8').slice(0, 64)
  if (!cliHead.startsWith('#!/usr/bin/env node\n')) fail('dist/cli.js 缺少 #!/usr/bin/env node shebang。')

  const nativeDir = join(rootDir, 'dist', 'native')
  let nativeFiles
  try {
    nativeFiles = readdirSync(nativeDir).sort()
  } catch {
    fail('缺少 dist/native 目录。')
  }
  if (JSON.stringify(nativeFiles) !== JSON.stringify(EXPECTED_NATIVE)) {
    fail(`dist/native 产物不匹配：期望 ${EXPECTED_NATIVE.join(', ')}，实际 ${nativeFiles.join(', ') || '（空）'}。正式发布包须在 macOS ARM64 上构建。`)
  }

  const movePath = join(nativeDir, 'move-darwin-arm64')
  const moveStat = statSync(movePath)
  if ((moveStat.mode & 0o111) === 0) {
    fail(`dist/native/move-darwin-arm64 缺少可执行权限（mode=0o${(moveStat.mode & 0o777).toString(8)}）。`)
  }
  assertMachOArm64(movePath, MH_EXECUTE, 'dist/native/move-darwin-arm64')
  assertMachOArm64(join(nativeDir, 'path-darwin-arm64.node'), MH_BUNDLE, 'dist/native/path-darwin-arm64.node')

  return {
    name: manifest.name,
    version: manifest.version,
    nativeFiles,
  }
}

export function verifyBuild({ root = fileURLToPath(new URL('..', import.meta.url)), platform = process.platform, arch = process.arch } = {}) {
  if (platform !== 'darwin' || arch !== 'arm64') {
    fail(`当前平台为 ${platform}/${arch}；npm 正式打包与发布仅允许在 darwin/arm64（Apple Silicon macOS）执行。源码构建请使用 npm run build。`)
  }
  const summary = verifyPackageDirectory(root)
  return { ok: true, mode: 'build', ...summary }
}

export function verifyTarball(tarballPath) {
  const fullPath = resolve(tarballPath)
  let raw
  try { raw = readFileSync(fullPath) } catch (error) { fail(`无法读取 tarball ${fullPath}：${error.message}`) }
  const sha256 = createHash('sha256').update(raw).digest('hex')

  const list = spawnSync('tar', ['-tzf', fullPath], { encoding: 'utf8' })
  if (list.error) throw list.error
  if (list.status !== 0) fail(`tar 列表读取失败：${list.stderr || list.stdout}`)
  const entries = list.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
  for (const entry of entries) {
    const clean = entry.replace(/^package\//u, '')
    const base = clean.split('/').at(-1)
    if (FORBIDDEN_ENTRIES.has(base) || clean.endsWith('.tgz')) {
      fail(`tarball 包含禁止发布的杂项文件：${entry}`)
    }
  }

  const staging = mkdtempSync(join(tmpdir(), 'sfb-release-gate-'))
  try {
    const extract = spawnSync('tar', ['-xzf', fullPath, '-C', staging], { encoding: 'utf8' })
    if (extract.error) throw extract.error
    if (extract.status !== 0) fail(`tar 解压失败：${extract.stderr || extract.stdout}`)
    const pkgDir = join(staging, 'package')
    const summary = verifyPackageDirectory(pkgDir)
    return { ok: true, mode: 'tarball', ...summary, fileCount: entries.length, sha256 }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const arg = process.argv[2]
  try {
    const result = !arg || arg === '--build' ? verifyBuild() : verifyTarball(arg)
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
