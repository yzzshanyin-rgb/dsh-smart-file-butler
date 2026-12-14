// Supply the built pre-v4 checkout; only synthetic records are written.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
import { Store } from '../dist/store.js'
import { Guard } from '../dist/guard.js'
import { checkBackup, listBackups, restoreBackup } from '../dist/state.js'
import { resolvedPath } from './fixture.mjs'

assert.ok(process.argv[2], '请指定已构建的 v3 源码目录')
const { Store: Previous } = await import(pathToFileURL(resolve(process.argv[2], 'dist/store.js')))
const path = await mkdtemp(join(resolvedPath, '.sfb-test-upgrade-'))
const input = join(path, 'data')
const state = join(path, 'state')
await mkdir(input)
await mkdir(state, { mode: 0o700 })
const guard = new Guard(state)
const root = { id: randomUUID(), ...guard.authorize(input), revision: randomUUID(), maxDepth: 10, exclude: [] }
const ids = []
let store
function bytes(dir) {
  return readdirSync(dir, { withFileTypes: true }).reduce((n, item) => {
    const path = join(dir, item.name)
    return n + (item.isDirectory() ? bytes(path) : statSync(path).size)
  }, 0)
}
try {
  store = new Previous(state, guard)
  store.addRoot(root)
  for (const count of [99900, 10000]) {
    const id = randomUUID()
    ids.push(id)
    const scan = { id, rootId: root.id, status: 'running', startedAt: Date.now(), files: 0, directories: 0, warnings: [], failed: 0 }
    store.addScan(scan)
    const row = (name, kind, relativePath = name) => ({ id: randomUUID(), kind, name, relativePath,
      fingerprint: '0:1:3:123:123:123', identity: '0:1', size: 3, modifiedAt: -86400000, extension: 'txt',
      classification: kind === 'file' ? { category: '文档', method: 'extension' } : null })
    for (let folder = 0; folder < 100; folder++) {
      const batch = [row('d' + folder, 'directory')]
      scan.directories++
      for (let n = 0; n < count / 100; n++) {
        const name = '文件-' + n + '.txt'
        batch.push(row(name, 'file', 'd' + folder + '/' + name))
        scan.files++
      }
      store.saveProgress(scan, batch)
    }
    store.saveProgress({ ...scan, status: 'completed', finishedAt: Date.now() }, [])
  }
  store.close()
  store = undefined
  const initial = bytes(state)
  const peak = new Int32Array(new SharedArrayBuffer(4))
  const monitor = new Worker(`
    const {workerData} = require('node:worker_threads')
    const {readdirSync, statSync} = require('node:fs')
    const {join} = require('node:path')
    const bytes = ${bytes.toString()}
    setInterval(() => { try { workerData.peak[0] = Math.max(workerData.peak[0], bytes(workerData.state)) } catch {} }, 20)
  `, { eval: true, workerData: { state, peak } })
  const start = performance.now()
  try { store = new Store(state, guard) } finally { await monitor.terminate() }
  console.log({ rows: 110100, ms: Math.round(performance.now() - start), initial, peakBytes: peak[0],
    after: bytes(state), peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) })
  assert.equal(store.query(ids[0], { modifiedBefore: -1 }, 0, 0).total, 99900)
  const seen = new Set()
  for (let offset = 0; offset < 99900; offset += 1000) {
    for (const item of store.query(ids[0], {}, offset, 1000).files) seen.add(item.id)
  }
  assert.equal(seen.size, 99900)
  const backup = listBackups(state).find((item) => item.kind === 'migration')
  assert.equal(checkBackup(state, backup.name).version, 3)
  const current = store.backup()
  assert.equal(checkBackup(state, current).version, 4)
  store.close()
  store = undefined
  restoreBackup(state, current)
  store = new Store(state, guard)
  assert.equal(store.query(ids[1], {}, 0, 0).total, 10000)
  assert.equal(store.root(root.id).needsReauthorization, true)
} finally {
  store?.close()
  await rm(path, { recursive: true, force: true })
}
