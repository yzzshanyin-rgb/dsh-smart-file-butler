import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'

export const name = 'smart-file-butler-smoke'
export const inject = ['tools']

export function apply(ctx) {
  const state = new AbortController()
  ctx.effect(() => {
    void probe(ctx, state.signal).catch((error) =>
      writeFile(process.env.SFB_SMOKE_REPORT, JSON.stringify({ ok: false, error: String(error) }),
        { mode: 0o600 }))
    return () => state.abort()
  })
}

async function probe(ctx, signal) {
  const tools = [
    'roots', 'scan', 'scan_status', 'scan_cancel', 'classify', 'duplicates', 'plan', 'plan_detail', 'history', 'undo_preview', 'search',
  ].map((suffix) => `smart_file_${suffix}`)
  const invoke = async (name, args) => {
    const tool = ctx.tools.get(`smart_file_${name}`)
    const result = await tool.execute(args, { signal })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.data
  }

  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if (tools.every((name) => ctx.tools.get(name))) break
    } catch (error) {
      // DSH 0.3 mounts the native registry separately from the tools service.
      if (error.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error
    }
    await setTimeout(50, undefined, { signal })
  }
  assert.ok(tools.every((name) => ctx.tools.get(name)), '缺少 DSH 工具注册')
  assert.equal(ctx.tools.get('smart_file_apply'), undefined)
  assert.equal(ctx.tools.get('smart_file_undo'), undefined)
  const [root] = await invoke('roots', {})
  assert.equal(root.id, process.env.SFB_SMOKE_ROOT)
  const { id: scanId } = await invoke('scan', { rootId: root.id })
  let status
  for (let attempt = 0; attempt < 100; attempt++) {
    status = await invoke('scan_status', { scanId })
    if (status.status === 'completed') break
    await setTimeout(50, undefined, { signal })
  }
  assert.equal(status.status, 'completed', JSON.stringify(status))
  assert.equal(status.files, 2)
  const plan = await invoke('plan', { scanId })
  assert.equal(plan.operationCount, 2)
  assert.deepEqual(plan.operations.map((operation) => operation.target), ['文档/a.txt', '文档/b.txt'])
  assert.equal((await invoke('duplicates', { scanId })).groupCount, 1)
  await writeFile(process.env.SFB_SMOKE_REPORT, JSON.stringify({ ok: true, registeredTools: tools.length, files: status.files }), { mode: 0o600 })
}
