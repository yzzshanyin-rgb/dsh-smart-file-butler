import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { verifyBrowser } from './dsh-browser.mjs'
import { resolvedPath } from './fixture.mjs'

const dsh = process.argv[2] || 'dsh'
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const version = spawnSync(dsh, ['--version'], { encoding: 'utf8' })
assert.equal(version.status, 0, version.error?.message || version.stderr)
const hostVersion = version.stdout.trim()
assert.equal(manifest.engines.dsh, '0.2.2-rc.5 || >=0.3.0-rc.2 <1.0.0-0')
assert.ok(supportsDshVersion(hostVersion), '未验证的 DSH 版本 ' + hostVersion)
const fixture = await mkdtemp(join(resolvedPath, '.sfb-test-host-'))
const stateDir = join(fixture, 'state')
const input = join(fixture, 'files')
const report = join(fixture, 'report.json')
const dshHome = join(fixture, 'dsh-home')
const patch = join(fixture, 'probe.yml')
const diagnostics = process.env.SFB_TEST_CORRUPT === '1'
let host
let exit

try {
  const port = await availablePort()
  await mkdir(input)
  const butler = new Butler(settings({ stateDir }))
  const root = butler.authorize(input, 6, [], true, Boolean(process.env.SFB_TEST_BROWSER))
  if (diagnostics) butler.backup()
  await butler.close()
  if (diagnostics) await writeFile(join(stateDir, 'butler.sqlite3'), 'simulated database corruption')
  await writeFile(join(input, 'a.txt'), 'test only')
  await writeFile(join(input, 'b.txt'), 'test only')
  if (process.env.SFB_TEST_RESTRICTED) await chmod(input, 0o500)
  await writeFile(patch, `- insert:\n    - id: smart-file-butler-probe\n      name: ${JSON.stringify(join(resolvedPath, 'test', 'dsh-probe.mjs'))}\n`)
  const env = {
    ...process.env, DSH_HOME: dshHome, XDG_CACHE_HOME: join(fixture, 'cache'),
    SFB_STATE_DIR: stateDir, SFB_SMOKE_ROOT: root.id, SFB_SMOKE_REPORT: report,
  }
  const pack = process.argv[3]
  if (pack) {
    assert.ok(isAbsolute(pack), 'Bundle 路径必须为绝对路径')
    const installed = spawnSync(dsh, ['plugin', '--profile', 'web', 'add', `file:${pack}`], {
      env, encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(installed.status, 0, installed.error?.message || 'DSH 插件安装失败')
    const installedManifest = JSON.parse(await readFile(
      join(dshHome, 'profiles/web/node_modules', manifest.name, 'package.json'), 'utf8'))
    assert.equal(installedManifest.version, manifest.version)
    assert.equal(installedManifest.engines.dsh, manifest.engines.dsh)
  }
  const overlays = pack ? [] : ['--patch', join(resolvedPath, 'cordis.dev.yml')]
  const probe = diagnostics ? [] : ['--patch', patch]
  host = spawn(dsh, ['web', ...overlays, ...probe, '--host', '127.0.0.1', '--port', String(port), '--no-open'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [host.stdout, host.stderr]) {
    stream.on('data', (chunk) => { log = (log + chunk.toString()).slice(-12_000) })
  }
  exit = once(host, 'exit')
  const redact = (value) => value.replace(/([?&](?:token|code)=)[^&\s]+/giu, '$1[redacted]')
  let result
  // The tool probe may finish before DSH has printed its browser login URL.
  if (diagnostics || process.env.SFB_TEST_BROWSER) {
    const ready = /[?&]token=[^&\s]+/u
    for (let attempt = 0; attempt < 150 && host.exitCode === null && !ready.test(log); attempt++) {
      await setTimeout(100)
    }
    assert.ok(ready.test(log), '等待 DSH 登录链接超时')
  }
  if (diagnostics) {
    result = { ok: log.includes('SFB_STATE_CORRUPT') }
  } else {
    result = await waitForReport(host, report)
  }
  const safeLog = redact(log)
  assert.equal(result?.ok, true, JSON.stringify(result) + '\n' + safeLog)
  let browser
  try {
    if (process.env.SFB_TEST_BROWSER || diagnostics) browser = await verifyBrowser(port, log, input, diagnostics)
  } catch (error) {
    throw new Error(redact(error.stack || String(error)))
  }
  if (diagnostics) {
    const resumed = new Butler(settings({ stateDir }))
    try {
      assert.equal(resumed.database().restored, true)
      assert.equal(resumed.roots().find((entry) => entry.id === root.id)?.needsReauthorization, true)
    } finally {
      await resumed.close()
    }
  }
  console.log(JSON.stringify({ dsh: version.stdout.trim(), mode: pack ? 'bundle' : 'overlay', ...result, browser, diagnostics }))
} finally {
  if (host?.exitCode === null) host.kill('SIGTERM')
  if (exit) await exit
  if (process.env.SFB_TEST_RESTRICTED) await chmod(input, 0o700)
  await rm(fixture, { recursive: true, force: true })
}

async function availablePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return address.port
}

async function waitForReport(host, path) {
  for (let attempt = 0; attempt < 200 && host.exitCode === null; attempt++) {
    try {
      return JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    }
    await setTimeout(100)
  }
}

function supportsDshVersion(version) {
  if (version === '0.2.2-rc.5') return true
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(version)
  if (!match) return false
  const [, major, minor, patch, prerelease] = match
  if (Number(major) !== 0 || Number(minor) < 3) return false
  if (Number(minor) === 3 && Number(patch) === 0 && prerelease) {
    const rc = /^rc\.(\d+)$/u.exec(prerelease)
    return Boolean(rc && Number(rc[1]) >= 2)
  }
  return true
}
