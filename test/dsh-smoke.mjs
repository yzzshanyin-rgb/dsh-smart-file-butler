import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { verifyBrowser } from './dsh-browser.mjs'
import { resolvedPath } from './fixture.mjs'

const dsh = process.argv[2] || 'dsh'
const version = spawnSync(dsh, ['--version'], { encoding: 'utf8' })
assert.equal(version.stdout?.trim(), '0.2.2-rc.5', version.error?.message || version.stderr)
const fixture = await mkdtemp(join(resolvedPath, '.sfb-test-host-'))
const stateDir = join(fixture, 'state')
const input = join(fixture, 'files')
const report = join(fixture, 'report.json')
const dshHome = join(fixture, 'dsh-home')
const patch = join(fixture, 'probe.yml')
let host
let exit

try {
  const port = await availablePort()
  await mkdir(input)
  const butler = new Butler(settings({ stateDir }))
  const root = butler.authorize(input, 6, [], true, Boolean(process.env.SFB_TEST_BROWSER))
  await butler.close()
  await writeFile(join(input, 'a.txt'), 'test only')
  await writeFile(join(input, 'b.txt'), 'test only')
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
    assert.equal(installed.status, 0, installed.stderr || installed.stdout || installed.error?.message)
  }
  const overlays = pack ? [] : ['--patch', join(resolvedPath, 'cordis.dev.yml')]
  host = spawn(dsh, ['web', ...overlays, '--patch', patch, '--host', '127.0.0.1', '--port', String(port), '--no-open'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [host.stdout, host.stderr]) {
    stream.on('data', (chunk) => { log = (log + chunk.toString()).slice(-12_000) })
  }
  exit = once(host, 'exit')
  const result = await waitForReport(host, report)
  const redact = (value) => value.replace(/([?&](?:token|code)=)[^&\s]+/giu, '$1[redacted]')
  const safeLog = redact(log)
  assert.equal(result?.ok, true, JSON.stringify(result) + '\n' + safeLog)
  let browser
  try {
    if (process.env.SFB_TEST_BROWSER) browser = await verifyBrowser(port, log, input)
  } catch (error) {
    throw new Error(redact(error.stack || String(error)))
  }
  console.log(JSON.stringify({ dsh: version.stdout.trim(), mode: pack ? 'bundle' : 'overlay', ...result, browser }))
} finally {
  if (host?.exitCode === null) host.kill('SIGTERM')
  if (exit) await exit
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
