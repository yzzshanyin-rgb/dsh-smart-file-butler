import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { Guard, canMove } from '../dist/guard.js'
import { resolvedPath } from './fixture.mjs'

test('缺少对应原生适配时拒绝读取或修改', { skip: process.platform !== 'win32' }, async (t) => {
  const directory = await mkdtemp(join(resolvedPath, '.sfb-test-platform-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  assert.equal(canMove(), false)
  assert.throws(() => new Guard(directory), { code: 'SFB_PLATFORM_UNSUPPORTED' })
})
