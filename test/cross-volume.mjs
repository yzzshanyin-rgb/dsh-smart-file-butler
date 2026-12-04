import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { resolvedPath } from './fixture.mjs'

const fixture = await mkdtemp(join(resolvedPath, '.sfb-test-volume-'))
const input = join(fixture, 'input')
const mount = join(input, 'mounted')
const image = join(fixture, 'sandbox.sparseimage')
let butler
let attached = false

function disk(...args) {
  const call = spawnSync('/usr/bin/hdiutil', args, { timeout: 20_000, encoding: 'utf8' })
  assert.equal(call.status, 0, call.stderr || call.error?.message)
}

try {
  await mkdir(mount, { recursive: true })
  await writeFile(join(input, 'sample.txt'), 'cross-volume fixture')
  butler = new Butler(settings({ stateDir: join(fixture, 'state') }))
  const root = butler.authorize(input, 6, [], false, true)
  const scan = butler.startScan(root.id)
  await butler.waitForScan(scan.id)
  const plan = await butler.createPlan(scan.id, { relativeDirectory: 'mounted' })
  disk('create', '-size', '32m', '-type', 'SPARSE', '-fs', 'HFS+', '-volname', 'SFBIntegration', image)
  disk('attach', '-nobrowse', '-noautoopen', '-mountpoint', mount, image)
  attached = true
  const { token } = butler.operations.approve(plan.id, plan.digest, 'volume-test')
  const batch = butler.operations.start(plan.id, plan.digest, token, 'volume-test')
  await butler.operations.wait(batch.id)
  assert.equal(butler.batch(batch.id).entries[0].code, 'SFB_CROSS_VOLUME_UNSUPPORTED')
  assert.equal(await readFile(join(input, 'sample.txt'), 'utf8'), 'cross-volume fixture')
  await assert.rejects(readFile(join(mount, 'sample.txt')), { code: 'ENOENT' })
  console.log('真实挂载卷跨卷拒绝验证通过')
} finally {
  await butler?.close()
  if (attached) disk('detach', mount)
  await rm(fixture, { recursive: true, force: true })
}
