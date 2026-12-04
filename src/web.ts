import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { Butler } from './butler.js'
import { canMove, excludedNames } from './guard.js'
import type { PlanEdit } from './plans.js'
import { ButlerError, errorCode } from './types.js'
import type { Plan } from './types.js'

export const webPath = '/smart-file-butler'

interface Peer {
  readonly principal: { readonly kind: string }
}

interface WebServer {
  getOrigin(): string
  tapIndex?(transform: (html: string) => string): () => void
  register(route: {
    kind: 'exact'
    path: string
    handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
  }): () => void
}

// The pinned host admits gateway calls itself, but custom WebServer routes
// must call the Connection service explicitly.
interface Connection {
  browserPeer?: Peer
  admit(req: IncomingMessage): { peer: Peer } | { rejection: number }
}

interface Session {
  id: string
  nonce: string
  expiresAt: number
}

const uiDirectory = new URL('./ui/', import.meta.url)
const defaultHeaders = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
}

function send(res: ServerResponse, status: number, type: string, data: string | Buffer) {
  res.writeHead(status, { ...defaultHeaders, 'content-type': type })
  res.end(data)
}

const json = (res: ServerResponse, status: number, value: unknown) =>
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value))

function loopback(host: string) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '::ffff:127.0.0.1'
}

function browserSource(req: IncomingMessage, server: WebServer) {
  return loopback(new URL(server.getOrigin()).hostname) &&
    typeof req.socket.remoteAddress === 'string' && loopback(req.socket.remoteAddress) &&
    typeof req.headers.host === 'string' &&
    loopback(new URL(`http://${req.headers.host}`).hostname) &&
    !req.headers.forwarded && !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host'] &&
    req.headers['sec-fetch-site'] !== 'cross-site'
}

function browserPost(req: IncomingMessage, server: WebServer) {
  const origin = new URL(server.getOrigin())
  return req.headers.origin === `${origin.protocol}//${req.headers.host}` &&
    req.headers['sec-fetch-site'] === 'same-origin' &&
    req.headers['content-type']?.split(';')[0]?.trim() === 'application/json'
}

function invalid(): never {
  throw new ButlerError('SFB_INVALID_ARGUMENT', '请求参数不完整或格式不正确。')
}

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid()
  return input as Record<string, unknown>
}

function string(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) return invalid()
  return value
}

function optional(value: unknown) {
  return value === undefined ? undefined : string(value)
}

function boolean(value: unknown, fallback = false) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') return invalid()
  return value
}

function integer(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) return invalid()
  return value
}

function strings(value: unknown) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 100) return invalid()
  return value.map((entry) => string(entry, 255))
}

function uid(value: unknown) {
  const id = string(value, 64)
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(id)) return invalid()
  return id
}

function edits(value: unknown): PlanEdit[] {
  if (!Array.isArray(value) || value.length > 1000) return invalid()
  const result = value.map((entry) => {
    const edit = object(entry)
    return { id: uid(edit.id), selected: boolean(edit.selected), target: optional(edit.target) }
  })
  if (new Set(result.map((edit) => edit.id)).size !== result.length) return invalid()
  return result
}

async function body(req: IncomingMessage) {
  const cap = 256 * 1024
  if (Number(req.headers['content-length']) > cap) return invalid()
  const chunks = []
  let length = 0
  for await (const data of req) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as string)
    length += chunk.length
    if (length > cap) return invalid()
    chunks.push(chunk)
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch {
    return invalid()
  }
}

function preview(plan: Plan, offset: number, limit: number) {
  const { operations, ...summary } = plan
  return {
    ...summary, total: operations.length,
    moves: operations.filter((operation) => operation.selected && operation.type === 'MOVE').length,
    renames: operations.filter((operation) => operation.selected && operation.type === 'RENAME').length,
    conflicts: operations.filter((operation) => operation.conflict).length,
    operations: operations.slice(offset, offset + limit).map(({ fingerprint: _private, ...op }) => op),
  }
}

async function dispatch(butler: Butler, args: Record<string, unknown>, owner: Session) {
  const action = string(args.action, 32)
  const offset = integer(args.offset, 0, 100_000)
  const limit = integer(args.limit, 25, 100)
  const planPage = (plan: Plan) => preview(plan, offset, limit)

  switch (action) {
    case 'roots':
      return { roots: butler.roots(), writable: canMove(), excludedNames, retention: butler.config.historyRetentionDays,
        ai: butler.config.enableAI ? { host: new URL(butler.config.aiEndpoint).host, model: butler.config.aiModel } : null }
    case 'root-add': {
      return butler.authorize(string(args.path), integer(args.maxDepth, butler.config.maxDepth, 64),
        strings(args.exclude), boolean(args.shareMetadata), boolean(args.allowWrite))
    }
    case 'root-update': {
      return butler.updateRoot(uid(args.rootId), {
        maxDepth: integer(args.maxDepth, butler.config.maxDepth, 64), exclude: strings(args.exclude),
        shareMetadata: boolean(args.shareMetadata), allowWrite: boolean(args.allowWrite),
      })
    }
    case 'root-revoke': return { revoked: butler.revoke(uid(args.rootId)) }
    case 'overview': return butler.overview(uid(args.rootId))
    case 'scan': return butler.startScan(uid(args.rootId), {
      includeHidden: boolean(args.includeHidden), recursive: boolean(args.recursive, true),
    })
    case 'scan-cancel': return { requested: butler.cancelScan(uid(args.scanId)) }
    case 'scan-status': return butler.status(uid(args.scanId), false, offset, limit)
    case 'classify': return butler.classifications(uid(args.scanId), offset, limit, false,
      args.mode === 'content' ? 'content' : 'rules')
    case 'ai': return butler.aiSuggestion(uid(args.scanId), uid(args.fileId))
    case 'duplicates': {
      return butler.duplicates(uid(args.scanId), integer(args.minSize, 0, Number.MAX_SAFE_INTEGER), limit)
    }
    case 'search': return butler.search(uid(args.scanId), {
      name: optional(args.name), extension: optional(args.extension), category: optional(args.category),
      directory: optional(args.directory), minSize: integer(args.minSize, 0, Number.MAX_SAFE_INTEGER),
      maxSize: integer(args.maxSize, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
      modifiedAfter: integer(args.modifiedAfter, 0, Number.MAX_SAFE_INTEGER),
      modifiedBefore: integer(args.modifiedBefore, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), offset, limit,
    })
    case 'plan': {
      const mode = string(args.mode ?? 'category')
      if (mode !== 'category' && mode !== 'rename' && mode !== 'combined') return invalid()
      return planPage(await butler.createPlan(uid(args.scanId), {
        mode, extension: optional(args.extension), relativeDirectory: optional(args.relativeDirectory),
        dateSource: args.dateSource === 'capture' ? 'capture' : args.dateSource === 'document' ? 'document' : 'modified',
        subcategory: optional(args.subcategory),
        classificationMode: args.classificationMode === 'content' ? 'content' : 'rules',
        renameTemplate: optional(args.renameTemplate),
      }))
    }
    case 'plan-detail': return planPage(butler.plan(uid(args.planId)))
    case 'plan-edit': return planPage(butler.operations.edit(uid(args.planId), string(args.digest, 64), edits(args.edits)))
    case 'plan-discard': return butler.operations.discard(uid(args.planId), string(args.digest, 64))
    case 'plan-select': return planPage(butler.operations.selectAll(uid(args.planId), string(args.digest, 64), boolean(args.selected)))
    case 'approve': return butler.operations.approve(uid(args.planId), string(args.digest, 64), owner.id)
    case 'execute': return butler.operations.start(uid(args.planId), string(args.digest, 64), string(args.token, 80), owner.id)
    case 'history': return butler.history(offset, limit, args.rootId === undefined ? undefined : uid(args.rootId))
    case 'batch': return butler.batch(uid(args.batchId), offset, limit)
    case 'report': return butler.batch(uid(args.batchId), 0, 100_000)
    case 'batch-cancel': return { requested: butler.operations.cancel(uid(args.batchId)) }
    case 'reconcile': return butler.operations.reconcile(uid(args.batchId))
    case 'undo': return planPage(butler.undoPreview(uid(args.batchId)))
    case 'cleanup': return { deleted: butler.operations.cleanup() }
    case 'rules': return butler.rules()
    case 'rules-save': return butler.setRules(args.rules)
    default: return invalid()
  }
}

export function registerWeb(ctx: Context, butler: Butler) {
  if (!butler.config.uiEnabled) return
  ctx.inject(['webServer', 'connection'], (scope) => {
    const { webServer: server, connection } = scope as Context & { webServer: WebServer; connection: Connection }
    const sessions = new Map<string, Session>()
    const register = (path: string, handler: (req: IncomingMessage, res: ServerResponse, browser: string) => void | Promise<void>) =>
      scope.effect(() => server.register({
        kind: 'exact', path,
        async handler(req, res) {
          try {
            const admission = connection.admit(req)
            if ('rejection' in admission) {
              return json(res, admission.rejection, { error: { code: 'SFB_FORBIDDEN', message: '请先在本机浏览器登录 DSH。' } })
            }
            const { peer } = admission
            if (peer !== connection.browserPeer || peer.principal.kind !== 'owner' ||
                !req.headers.cookie || !browserSource(req, server)) {
              return json(res, 403, { error: { code: 'SFB_FORBIDDEN', message: '此界面仅供本机 DSH 所有者访问。' } })
            }
            const browser = createHash('sha256').update(req.headers.cookie).digest('hex')
            await handler(req, res, browser)
          } catch (error) {
            if (res.headersSent || res.destroyed) return
            const code = errorCode(error)
            json(res, error instanceof ButlerError ? 400 : 500, {
              error: { code, message: error instanceof ButlerError ? error.message : '处理文件管家请求失败。' },
            })
          }
        },
      }))
    if (typeof server.tapIndex === 'function') scope.effect(() => server.tapIndex!((html) => {
      if (!loopback(new URL(server.getOrigin()).hostname)) return html
      return html.replace('</head>', `<link rel="stylesheet" href="${webPath}/entry.css"></head>`)
        .replace('</body>', `<a class="sfb-dsh-entry" href="${webPath}">智能文件管家</a></body>`)
    }))
    const html = readFileSync(new URL('index.html', uiDirectory), 'utf8')
    register(webPath, (req, res, browser) => {
      if (req.method !== 'GET') return send(res, 405, 'text/plain', '')
      const existing = sessions.get(browser)
      const session = existing && existing.expiresAt > Date.now() ? existing :
        { id: randomUUID(), nonce: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 8 * 3_600_000 }
      for (const [key, state] of sessions) if (state.expiresAt <= Date.now()) sessions.delete(key)
      if (sessions.size >= 128 && !sessions.has(browser)) sessions.delete(sessions.keys().next().value!)
      sessions.set(browser, session)
      send(res, 200, 'text/html; charset=utf-8', html.replace('SFB_BROWSER_NONCE', session.nonce))
    })
    for (const [name, type] of [['app.js', 'text/javascript'], ['style.css', 'text/css'], ['entry.css', 'text/css']] as const) {
      const asset = readFileSync(new URL(name, uiDirectory))
      register(`${webPath}/${name}`, (req, res) => {
        if (req.method !== 'GET') return send(res, 405, 'text/plain', '')
        send(res, 200, `${type}; charset=utf-8`, asset)
      })
    }
    register(`${webPath}/api`, async (req, res, browser) => {
      if (req.method !== 'POST') return send(res, 405, 'text/plain', '')
      const session = sessions.get(browser)
      if (!session || session.expiresAt <= Date.now() ||
          req.headers['x-sfb-nonce'] !== session.nonce || !browserPost(req, server)) {
        json(res, 403, { error: { code: 'SFB_FORBIDDEN', message: '浏览器会话无效，请刷新文件管家页面。' } })
        return
      }
      const data = await dispatch(butler, await body(req), session)
      json(res, 200, { data })
    })
  })
}
