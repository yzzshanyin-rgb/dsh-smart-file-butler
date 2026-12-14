import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { resolvedPath } from './fixture.mjs'

const disk = (...args) => {
  const call = spawnSync('/usr/bin/hdiutil', args, { timeout: 30_000, encoding: 'utf8' })
  assert.equal(call.status, 0, call.stderr || call.error?.message)
}

for (const fs of ['APFS', 'HFS+']) {
  const work = await mkdtemp(join(resolvedPath, '.sfb-test-roundtrip-'))
  const mount = join(work, 'input')
  const image = join(work, 'data.sparseimage')
  let butler, attached = false
  try {
    await mkdir(mount)
    disk('create', '-size', '256m', '-type', 'SPARSE', '-fs', fs, '-volname', 'SFBRoundtrip', image)
    disk('attach', '-nobrowse', '-noautoopen', '-mountpoint', mount, image)
    attached = true
    const input = join(mount, 'roundtrip')
    await mkdir(input)
    butler = new Butler(settings({ stateDir: join(work, 'state') }))
    const root = butler.authorize(input, 6, [], false, true)
    const capability = butler.rootCapability(root.id)
    console.log(fs, capability)
    const submit = async (plan) => {
      const { token } = butler.operations.approve(plan.id, plan.digest, 'test')
      const batch = butler.operations.start(plan.id, plan.digest, token, 'test')
      const result = await butler.operations.wait(batch.id)
      assert.equal(result.status, 'completed', JSON.stringify(butler.batch(batch.id).entries))
      return batch.id
    }
    for (const name of ['中文.txt', 'e\u0301.txt', '한글.txt', 'CON.txt', 'link.txt']) {
      await writeFile(join(input, name), name)
      if (name === 'link.txt') await link(join(input, name), join(input, 'other.bin'))
      const scan = await butler.waitForScan(butler.startScan(root.id).id)
      const plan = await butler.createPlan(scan.id, { mode: 'combined', renameTemplate: '新名', relativeDirectory: '資料', extension: 'txt' })
      const op = plan.operations.find((op) => op.source.normalize('NFC') === name.normalize('NFC'))
      assert.ok(op, JSON.stringify(scan))
      if (name === 'link.txt') {
        assert.equal(op.conflict, 'SFB_HARDLINK_READ_ONLY')
        assert.equal(await readFile(join(input, 'other.bin'), 'utf8'), name)
        assert.equal(await readFile(join(input, name), 'utf8'), name)
        console.log(fs, name, 'read only')
        continue
      }
      const selected = butler.operations.edit(plan.id, plan.digest, plan.operations.map((item) => ({ id: item.id, selected: item === op })))
      assert.equal(selected.operationCount, 1, JSON.stringify(selected))
      if (capability.canExecute) {
        const batch = await submit(selected)
        assert.equal(await readFile(join(input, op.target), 'utf8'), name)
        await submit(butler.undoPreview(batch))
      } else {
        assert.throws(() => butler.operations.approve(selected.id, selected.digest, 'test'))
      }
      assert.ok((await readdir(input)).includes(op.source))
      assert.equal(await readFile(join(input, name), 'utf8'), name)
      if (name === 'link.txt') assert.equal(await readFile(join(input, 'other.bin'), 'utf8'), name)
      console.log(fs, name, capability.canExecute ? 'moved + restored' : 'read only')
    }
  } finally {
    await butler?.close()
    if (attached) disk('detach', mount)
    await rm(work, { recursive: true, force: true })
  }
}
