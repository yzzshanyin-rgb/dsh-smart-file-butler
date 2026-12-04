import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { relative, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'
import { resolvedPath } from './fixture.mjs'

const fixture = await mkdtemp(join(resolvedPath, '.sfb-test-bench-'))
const directory = join(fixture, 'input')
let butler
try {
  await mkdir(directory)
  for (let folder = 0; folder < 100; folder++) {
    const category = join(directory, String(folder))
    await mkdir(category)
    await Promise.all(Array.from({ length: 100 }, (_, file) =>
      writeFile(join(category, `文件-${file}.txt`), `benchmark ${folder} ${file}`)))
  }
  butler = new Butler(settings({ stateDir: join(fixture, 'state') }))
  const root = butler.authorize(directory)
  const startedAt = performance.now()
  const work = butler.startScan(root.id)
  const result = await butler.waitForScan(work.id)
  const elapsed = performance.now() - startedAt
  assert.equal(result.status, 'completed')
  assert.equal(result.files, 10_000)
  const ramMib = Math.round(process.resourceUsage().maxRSS / 1024)
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, files: result.files,
    directories: result.directories, elapsedMs: Math.round(elapsed), maxRamMiB: ramMib,
    fixture: relative(fixture, directory) }))
} finally {
  await butler?.close()
  await rm(fixture, { recursive: true, force: true })
}
