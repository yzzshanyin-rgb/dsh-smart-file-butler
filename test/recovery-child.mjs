import { randomUUID } from 'node:crypto'
import { mkdir, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { Store } from '../dist/store.js'
import { Guard } from '../dist/guard.js'

const [stateDir, planId, point] = process.argv.slice(2)
const guard = new Guard(stateDir)
const store = new Store(stateDir, guard)
const lock = guard.lock(join(store.path, 'operation.lock'))
assert.notEqual(lock, undefined)
const plan = store.plan(planId)
const root = store.root(plan.rootId)
const operation = plan.operations[0]
const batch = {
  id: randomUUID(), planId, planDigest: plan.digest, rootId: root.id, rootPath: root.path,
  scanId: plan.scanId, ruleVersion: plan.ruleVersion, startedAt: Date.now(), kind: 'organize',
  status: 'running', operationCount: 1, successCount: 0, failedCount: 0, skippedCount: 0, recoveryCount: 0,
}
store.transaction(() => store.beginBatch(batch, [{ operation, state: 'prepared', startedAt: Date.now() }]))
if (point === 'native-after-move') {
  await guard.move(root, operation, lock)
} else if (point === 'after-move') {
  // Manufacture the post-rename disk state only in the test fixture.
  const target = join(root.path, operation.target)
  await mkdir(dirname(target), { recursive: true })
  await rename(join(root.path, operation.source), target)
}
process.kill(process.pid, 'SIGKILL')
