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
