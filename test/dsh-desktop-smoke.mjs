// Launch only the bundled Desktop Host, with a fresh profile and test-only IPC login.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { resolvedPath } from './fixture.mjs'

const app = process.env.SFB_DESKTOP_APP || '/Applications/DeepSeek Harness.app'
const resources = join(app, 'Contents/Resources')
const dsh = join(resources, 'runtime/cli/bin/dsh')
const runtime = join(resources, 'app.asar/dsh')
const manifest = JSON.parse(await readFile(join(resolvedPath, 'package.json'), 'utf8'))
const spec = process.argv[2] === '--registry' ? manifest.name + '@' + manifest.version : 'file:' + resolve(process.argv[2])
const work = await mkdtemp(join(resolvedPath, '.sfb-test-desktop-'))
const profile = join(work, 'profiles/desktop')
const env = { ...process.env, DSH_HOME: work, XDG_CACHE_HOME: join(work, 'cache'), SFB_STATE_DIR: join(work, 'state') }
let child
try {
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host'] } },
  }))
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n')
  const installed = spawnSync(dsh, ['plugin', '--profile', 'desktop', 'add', spec],
    { env, timeout: 120_000, encoding: 'utf8' })
  assert.equal(installed.status, 0, 'Desktop profile installation failed')
  const pkg = JSON.parse(await readFile(join(profile, 'node_modules', manifest.name, 'package.json'), 'utf8'))
  assert.equal(pkg.version, manifest.version)
  assert.equal(pkg.engines.dsh, manifest.engines.dsh)
  const secret = randomBytes(32).toString('base64url')
  child = spawn(join(app, 'Contents/MacOS/DeepSeek Harness'), [
    '--expose-internals', join(runtime, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'),
    runtime, profile, join(resources, 'runtime/primary-runtime'),
  ], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const ready = await new Promise((done, reject) => {
    const timeout = setTimeout(() => reject(new Error('Desktop Host startup timeout')), 30_000).unref()
    child.once('error', reject)
    child.once('exit', () => reject(new Error('Desktop Host exited before startup')))
    child.on('message', (message) => {
      if (message.type === 'starting') child.send({ type: 'desktop-auth', secret })
      if (message.type === 'fatal') reject(new Error('Desktop Host startup failed'))
      if (message.type === 'ready') { clearTimeout(timeout); done(message) }
    })
  })
  assert.ok(ready.injections.some((row) => row.kind === 'html' && row.html.includes('href="/smart-file-butler"')))
  const { origin, hostname } = new URL(ready.url)
  assert.equal(hostname, '127.0.0.1')
  const url = origin + '/smart-file-butler'
  const headers = { cookie: 'dsh-desktop-session=' + secret }
  assert.ok([401, 403].includes((await fetch(url, { redirect: 'manual' })).status))
  const page = await fetch(url, { headers, redirect: 'manual' })
  assert.equal(page.status, 200)
  const nonce = (await page.text()).match(/name="sfb-nonce" content="([^"]+)"/u)?.[1]
  assert.ok(nonce)
  const response = await fetch(url + '/api', {
    method: 'POST', redirect: 'manual', body: JSON.stringify({ action: 'roots' }),
    headers: { ...headers, origin, 'Sec-Fetch-Site': 'same-origin', 'X-SFB-Nonce': nonce, 'Content-Type': 'application/json' },
  })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data.roots, [])
  console.log('Desktop Host: bundle, entry, authentication and API verified', pkg.version)
} finally {
  if (child && child.exitCode === null && !child.signalCode) {
    const exit = once(child, 'exit')
    const stop = setTimeout(() => child.kill('SIGKILL'), 5000).unref()
    if (child.connected) child.send({ type: 'shutdown' })
    else child.kill()
    await exit
    clearTimeout(stop)
  }
  await rm(work, { recursive: true, force: true })
}
