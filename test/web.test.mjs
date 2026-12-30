import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { registerWeb, webPath } from '../dist/web.js'

test('engines.dsh 允许 0.2.2-rc.5 及 0.3.0-rc.2 起的所有 0.x 小版本升级', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.engines.dsh, '0.2.2-rc.5 || >=0.3.0-rc.2 <1.0.0-0')
})

test('Web 绑定当前 DSH 登录，拒绝伪造端口及失效会话', async (t) => {
  const routes = new Map()
  const host = '127.0.0.1:3080'
  const webServer = {
    getOrigin: () => 'http://' + host,
    register: ({ path, handler, auth }) => {
      assert.equal(auth, 'required')
      routes.set(path, handler)
      return () => routes.delete(path)
    },
  }
  let peer = { principal: { kind: 'owner' } }
  let admitted = true
  const connection = {
    browserPeer: peer,
    admit: ({ headers }) => {
      assert.ok(!headers.cookie.includes(';'))
      return admitted ? { peer } : { rejection: 403 }
    },
  }
  const service = { path: '', error: new Error('diagnostic') }
  const scope = { webServer, connection, effect: (fn) => t.after(fn()) }
  registerWeb({ inject: (_, mount) => mount(scope) }, service)
  const cookie = (authority, login) => 'dsh-auth-' + createHash('sha256').update(authority).digest('base64url') + '=' + login
  const request = async (authority, login, extra = '', routePeer, prefix = 'v1.') => {
    const req = Readable.from([])
    req.method = 'GET'
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host: authority, cookie: (login ? cookie(authority, prefix + login) : '') + extra }
    const res = new EventEmitter()
    res.writeHead = (status) => { res.status = status }
    res.end = (body) => { res.nonce = body.match(/name="sfb-nonce" content="([^"]+)"/u)?.[1] }
    await routes.get(webPath)(req, res, routePeer)
    return res
  }
  assert.equal((await request('127.0.0.1:9999', 'one')).status, 403)
  const first = await request(host, 'one')
  assert.equal(first.status, 200)
  assert.ok(first.nonce)
  assert.equal((await request(host, 'one', '; other_dev_server=changed')).nonce, first.nonce)
  assert.notEqual((await request(host, 'two')).nonce, first.nonce)
  admitted = false
  assert.equal((await request(host, 'one')).status, 403)
  admitted = true
  assert.notEqual((await request(host, 'one')).nonce, first.nonce)

  // DSH 0.3 distinguishes a per-login owner from its in-process owner.
  connection.isTrustedRequest = () => true
  let injectEntry
  scope.inject = (keys, mount) => {
    assert.deepEqual(keys, ['connection.authentication'])
    mount(scope)
  }
  scope.on = (event, fn) => {
    assert.equal(event, 'webserver/index-inject')
    injectEntry = fn
  }
  registerWeb({ inject: (_, mount) => mount(scope) }, service)
  const login = new AbortController()
  peer = { principal: { kind: 'owner' }, signal: login.signal }
  const rows = []
  injectEntry(rows, peer)
  assert.deepEqual(rows.map((row) => row.placement), ['head', 'body'])
  const desktop = 'dsh-desktop-session=' + 'a'.repeat(43)
  const desktopPage = await request(host, '', desktop, peer)
  assert.equal(desktopPage.status, 200)
  assert.equal((await request(host, '', desktop + '; ' + desktop, peer)).status, 403)
  assert.equal((await request(host, 'three', '; ' + desktop, peer)).status, 403)
  const current = await request(host, 'three', '', peer)
  assert.equal(current.status, 200)
  assert.ok(current.nonce)
  assert.notEqual(current.nonce, desktopPage.nonce)
  assert.equal((await request(host, 'three', '', peer, 'v2.')).status, 403)
  assert.equal((await request(host, 'three', '', connection.browserPeer)).status, 403)
  assert.equal((await request(host, 'three')).status, 403)
  login.abort()
  assert.equal((await request(host, 'three', '', peer)).status, 403)
  peer = { principal: { kind: 'guest' } }
  assert.equal((await request(host, 'three', '', peer)).status, 403)
})

test('查重 JSON 报告票据单次有效且校验同源，history 拒绝非法类型', async (t) => {
  const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { setTimeout } = await import('node:timers/promises')
  const { resolvedPath } = await import('./fixture.mjs')
  const { Butler } = await import('../dist/butler.js')
  const { settings } = await import('../dist/config.js')

  const work = await mkdtemp(join(resolvedPath, '.sfb-web-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const rootPath = join(work, 'docs')
  await mkdir(rootPath)
  await writeFile(join(rootPath, 'a.txt'), 'dup')
  await writeFile(join(rootPath, 'b.txt'), 'dup')
  const butler = new Butler(settings({ stateDir: join(work, 'state') }))
  t.after(() => butler.close())
  const root = butler.authorize(rootPath)
  const run = await butler.waitForScan(butler.startScan(root.id).id)

  const routes = new Map()
  const host = '127.0.0.1:3081'
  const origin = 'http://' + host
  const peer = { principal: { kind: 'owner' } }
  const scope = {
    webServer: {
      getOrigin: () => origin,
      register: ({ path, handler }) => {
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
    connection: {
      browserPeer: peer,
      admit: () => ({ peer }),
    },
    effect: (fn) => t.after(fn()),
  }
  registerWeb({ inject: (_, mount) => mount(scope) }, butler)
  const cookie = 'dsh-auth-' + createHash('sha256').update(host).digest('base64url') + '=v1.owner'
  const pageReq = Readable.from([])
  pageReq.method = 'GET'
  pageReq.socket = { remoteAddress: '127.0.0.1' }
  pageReq.headers = { host, cookie }
  let nonce
  const pageRes = new EventEmitter()
  pageRes.writeHead = () => {}
  pageRes.end = (body) => { nonce = body.match(/name="sfb-nonce" content="([^"]+)"/u)?.[1] }
  await routes.get(webPath)(pageReq, pageRes, peer)

  const apiCall = async (body) => {
    const req = Readable.from([JSON.stringify(body)])
    req.method = 'POST'
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host, origin, cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-sfb-nonce': nonce }
    const res = new EventEmitter()
    res.writeHead = (status) => { res.status = status }
    res.end = (raw) => { res.body = JSON.parse(raw) }
    await routes.get(`${webPath}/api`)(req, res, peer)
    return res
  }

  const badHistory = await apiCall({ action: 'history', kind: 'delete' })
  assert.equal(badHistory.status, 400)
  const emptyGroup = await apiCall({ action: 'duplicates-quarantine', jobId: '00000000-0000-4000-8000-000000000000', groupId: '' })
  assert.equal(emptyGroup.status, 400)

  const trial = await apiCall({ action: 'rules-preview', rootId: root.id, rule: {
    id: 'r1', name: 'txt', priority: 1, enabled: true, when: { extensions: ['txt'] }, action: { directory: '文本' },
  } })
  assert.equal(trial.status, 200)
  assert.equal(trial.body.data.matchedCount, 2)

  const started = await apiCall({ action: 'duplicates-start', scanId: run.id, minSize: 0 })
  const jobId = started.body.data.jobId
  for (let i = 0; i < 200; i++) {
    const st = await apiCall({ action: 'duplicates-status', jobId })
    if (st.body.data.status === 'completed') break
    await setTimeout(10)
  }
  const ticketRes = await apiCall({ action: 'duplicates-report', jobId })
  assert.equal(ticketRes.status, 200)
  const reportUrl = ticketRes.body.data.url
  const getReport = async (url, fetchSite = 'same-origin') => {
    const req = Readable.from([])
    req.method = 'GET'
    req.url = url
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host, cookie, 'sec-fetch-site': fetchSite }
    const res = new EventEmitter()
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
    res.end = (raw) => { res.raw = raw }
    await routes.get(`${webPath}/duplicates-report`)(req, res, peer)
    return res
  }
  assert.equal((await getReport(reportUrl, 'cross-site')).status, 403)
  const first = await getReport(reportUrl)
  assert.equal(first.status, 200)
  assert.match(first.headers['content-disposition'], /attachment; filename="smart-file-duplicates-/u)
  assert.equal(JSON.parse(first.raw).totalPaths, 2)
  assert.equal((await getReport(reportUrl)).status, 403)
})

test('Web roots 返回宿主 maxDepth，新建与编辑严格校验 0/2/6 及越界深度', async (t) => {
  const { mkdtemp, rm, mkdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { homedir } = await import('node:os')
  const { Butler } = await import('../dist/butler.js')
  const { settings } = await import('../dist/config.js')

  for (const hostMax of [0, 2, 6]) {
    const dir = await mkdtemp(join(homedir(), `.sfb-depth-${hostMax}-`))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const folder = join(dir, 'work')
    await mkdir(folder)
    const butler = new Butler(settings({ stateDir: join(dir, 'state'), maxDepth: hostMax }))
    t.after(() => butler.close())
    const routes = new Map()
    const host = `127.0.0.1:${3090 + hostMax}`
    const origin = 'http://' + host
    const peer = { principal: { kind: 'owner' } }
    registerWeb({ inject: (_, mount) => mount({
      webServer: {
        getOrigin: () => origin,
        register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path) },
      },
      connection: { browserPeer: peer, admit: () => ({ peer }) },
      effect: (fn) => t.after(fn()),
    }) }, butler)
    const cookie = 'dsh-auth-' + createHash('sha256').update(host).digest('base64url') + '=v1.owner'
    let nonce
    const pageReq = Object.assign(Readable.from([]), { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host, cookie } })
    const pageRes = Object.assign(new EventEmitter(), { writeHead: () => {}, end: (body) => { nonce = body.match(/name="sfb-nonce" content="([^"]+)"/u)?.[1] } })
    await routes.get(webPath)(pageReq, pageRes, peer)
    const call = async (body) => {
      const req = Object.assign(Readable.from([JSON.stringify(body)]), {
        method: 'POST', socket: { remoteAddress: '127.0.0.1' },
        headers: { host, origin, cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-sfb-nonce': nonce },
      })
      const res = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status }, end(raw) { this.body = JSON.parse(raw) } })
      await routes.get(`${webPath}/api`)(req, res, peer)
      return res
    }
    const rootsRes = await call({ action: 'roots' })
    assert.equal(rootsRes.status, 200)
    assert.equal(rootsRes.body.data.maxDepth, hostMax)

    // Exceeding host maxDepth or negative is rejected on root-add
    assert.equal((await call({ action: 'root-add', path: folder, maxDepth: hostMax + 1 })).status, 400)
    assert.equal((await call({ action: 'root-add', path: folder, maxDepth: -1 })).status, 400)

    // Authorizing at exact hostMax boundary succeeds
    const added = await call({ action: 'root-add', path: folder, maxDepth: hostMax })
    assert.equal(added.status, 200)
    assert.equal(added.body.data.maxDepth, hostMax)

    // root-update boundary: hostMax + 1 rejected, 0 accepted
    const rootId = added.body.data.id
    const rev = added.body.data.revision
    assert.equal((await call({ action: 'root-update', rootId, expectedRevision: rev, maxDepth: hostMax + 1 })).status, 400)
    const updated = await call({ action: 'root-update', rootId, expectedRevision: rev, maxDepth: 0 })
    assert.equal(updated.status, 200)
    assert.equal(updated.body.data.maxDepth, 0)
  }
})
