import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

export function benchmarkQueries(service, id) {
  const query = { name: '文件-1', offset: 500, limit: 25 }
  const search = () => service.search(id, query)
  const counts = () => service.classifications(id, 0, 0)
  assert.equal(search().total, 1100)
  assert.equal(counts().total, 10000)
  const measure = (run) => {
    for (let i = 0; i < 3; i++) run()
    const samples = Array.from({ length: 30 }, () => {
      const start = performance.now()
      run()
      return +(performance.now() - start).toFixed(2)
    }).sort((a, b) => a - b)
    return { p50: samples[14], p95: samples[28] }
  }
  const rounds = Array.from({ length: 3 }, () => ({
    search: measure(search), counts: measure(counts), combined: measure(() => { counts(); search() }),
  }))
  const db = new DatabaseSync(join(service.config.stateDir, 'butler.sqlite3'), { readOnly: true })
  try {
    const v4 = db.prepare('PRAGMA user_version').get().user_version === 4
    const plans = v4 ? ['instr(name_lower,?)>0','extension=?','category=?','modified_at>=?','file_id=?'].map((condition) =>
      db.prepare("EXPLAIN QUERY PLAN SELECT data FROM entries WHERE scan_id=? AND kind='file' AND " + condition +
        ' ORDER BY relative_path COLLATE BINARY LIMIT 25 OFFSET 500').all(id, 'x').map((row) => row.detail)) : []
    console.log(JSON.stringify({ node: process.version, cpu: cpus()[0].model, rounds, plans }))
    if (v4) assert.ok(rounds.map(({ combined }) => combined.p95).sort((a,b) => a-b)[1] <= 85)
  } finally { db.close() }
}
