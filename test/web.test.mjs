import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { registerWeb, webPath } from '../dist/web.js'

test('Web 绑定当前 DSH 登录，拒绝伪造端口及失效会话', async (t) => {
  const routes = new Map()
  const host = '127.0.0.1:3080'
  const webServer = {
    getOrigin: () => 'http://' + host,
    register: ({ path, handler }) => {
      routes.set(path, handler)
      return () => routes.delete(path)
    },
  }
  const peer = { principal: { kind: 'owner' } }
  let admitted = true
  const connection = { browserPeer: peer, admit: () => admitted ? { peer } : { rejection: 403 } }
  registerWeb({ inject: (_, mount) => mount({ webServer, connection, effect: (fn) => t.after(fn()) }) },
    { path: '', error: new Error('diagnostic') })
  const cookie = (authority, login) => 'dsh-auth-' + createHash('sha256').update(authority).digest('base64url') + '=' + login
  const request = async (authority, login, extra = '') => {
    const req = Readable.from([])
    req.method = 'GET'
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host: authority, cookie: cookie(authority, login) + extra }
    const res = new EventEmitter()
    res.writeHead = (status) => { res.status = status }
    res.end = (body) => { res.nonce = body.match(/name="sfb-nonce" content="([^"]+)"/u)?.[1] }
    await routes.get(webPath)(req, res)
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
})
