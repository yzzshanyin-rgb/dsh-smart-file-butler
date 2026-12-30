import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import type { Context } from '@deepseek-ai/cordis'
import { Butler, privacy } from './butler.js'
import { canMove, excludedNames } from './guard.js'
import { summarizePlan } from './plans.js'
import { filters, SEARCH_SORTS } from './scope.js'
import type { Filters, Scope, SearchSort } from './scope.js'
import type { PlanEdit } from './plans.js'
import { checkBackup, listBackups, restoreBackup, stateFailure } from './state.js'
import { ButlerError, errorCode } from './types.js'
import type { Batch, Plan, PrivacyLevel, Root } from './types.js'

export const webPath = '/smart-file-butler'

interface Peer {
  readonly principal: { readonly kind: string }
  readonly signal?: AbortSignal
}

interface WebServer {
  getOrigin(): string
  tapIndex?(transform: (html: string) => string): () => void
  register(route: {
    kind: 'exact'
    path: string
    auth: 'required'
    handler(req: IncomingMessage, res: ServerResponse, peer?: Peer): void | Promise<void>
  }): () => void
}

// DSH 0.2 uses a shared browser peer. DSH 0.3 supplies the admitted login
// peer to the route and reserves connection.browserPeer for in-process calls.
interface Connection {
  browserPeer?: Peer
  admit(req: Pick<IncomingMessage, 'headers' | 'method' | 'url' | 'socket'>): { peer: Peer } | { rejection: number }
}

interface Session {
  id: string
  nonce: string
  expiresAt: number
  controller: AbortController
  report?: { ticket: string; batchId: string; expiresAt: number }
  duplicateReport?: { ticket: string; jobId: string; expiresAt: number }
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

const errorAdvice: Record<string, [string, string]> = {
  SFB_BUSY: ['busy', '请稍后查询状态，避免重复确认。'],
  SFB_ROOT_STALE: ['permission', '重新核对最新权限，只能重新套用扫描设置。'],
  SFB_RULES_STALE: ['rules', '请核对当前全局规则和草稿。'],
  SFB_SCOPE_CHANGED: ['preview', '重新查找并确认本次范围。'],
  SFB_RECOVERY_STALE: ['recovery', '重新查看原批次和待核实项。'],
  SFB_AI_PREVIEW_STALE: ['privacy', '请重新核对接收方和发送字段。'],
  SFB_PARENT_CHANGED: ['preview', '重新核对父目录和目标。'],
  SFB_PERMISSION_DENIED: ['permission', '检查目录及 macOS 的文件访问权限。'],
  SFB_READ_ONLY_ROOT: ['permission', '在目录与规则中检查写入授权。'],
  SFB_ROOT_NOT_AUTHORIZED: ['permission', '检查目录是否仍存在，以及授权是否有效。'],
  SFB_FILE_CHANGED: ['preview', '重新扫描目录，再生成预览。'],
  SFB_PLAN_EXPIRED: ['preview', '返回整理预览重新生成，并逐项核对目标。'],
  SFB_APPROVAL_EXPIRED: ['preview', '重新审查当前预览并确认。'],
  SFB_TARGET_EXISTS: ['preview', '保留原文件或修改目标名称。'],
  SFB_RECOVERY_REQUIRED: ['recovery', '在异常恢复中核实源和目标的状态。'],
  SFB_STATE_CORRUPT: ['database', '重启文件管家后可进入只读诊断并选择备份。'],
  SFB_STATE_VERSION: ['database', '确认当前插件支持该数据库版本，或在诊断界面检查备份。'],
  SFB_STATE_MIGRATION: ['database', '检查可用磁盘空间，或从已校验的备份恢复。'],
  SFB_AI_PRIVACY: ['privacy', '检查目录的 AI 数据权限。已发出的数据无法自动撤回。'],
  SFB_AI_UNAVAILABLE: ['privacy', '检查 AI 服务地址、模型及密钥，或继续使用离线规则。'],
  SFB_PLATFORM_UNSUPPORTED: ['permission', '在目录与规则中查看系统、沙箱和文件系统检测结果。'],
  SFB_CROSS_VOLUME_UNSUPPORTED: ['permission', '选择同一授权卷内的源和目标。'],
  SFB_SANDBOX_UNAVAILABLE: ['permission', '当前 macOS 宿主环境不允许启用写入沙箱。扫描和预览仍可用。'],
  SFB_SANDBOX_SETUP_FAILED: ['permission', '写入沙箱自检失败。请检查插件版本或联系维护者。'],
  SFB_INVALID_TARGET: ['preview', '缩短目标路径或减少目录层级后再生成预览。'],
  SFB_NEEDS_RECOVERY: ['recovery', '在异常恢复中核实此次写入的源和目标。'],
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

function equalSecret(actual: unknown, expected: string) {
  if (typeof actual !== 'string') return false
  const bytes = Buffer.from(actual)
  const secret = Buffer.from(expected)
  return bytes.length === secret.length && timingSafeEqual(bytes, secret)
}

// Select exactly one UI credential. DSH verifies it and supplies its peer.
// An API cookie (v2) can also be an owner but cannot approve file operations.
function browserLogin(req: IncomingMessage, server: WebServer, hasRoutePeer: boolean) {
  const url = new URL(new URL(server.getOrigin()).protocol + '//' + req.headers.host)
  const audience = url.protocol === 'https:' ? url.origin : url.host
  const webName = 'dsh-auth-' + createHash('sha256').update(audience).digest('base64url')
  let cookie: string | undefined
  for (const part of req.headers.cookie?.split(';') ?? []) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const name = part.slice(0, index).trim()
    const desktop = hasRoutePeer && name === 'dsh-desktop-session'
    if (!desktop && name !== webName) continue
    const value = part.slice(index + 1).trim()
    if (cookie || (desktop ? !/^[A-Za-z0-9_-]{43}$/u.test(value) : !value.startsWith('v1.'))) {
      throw new ButlerError('SFB_FORBIDDEN', '仅支持单一的 DSH 页面登录。')
    }
    cookie = name + '=' + value
  }
  if (!cookie) throw new ButlerError('SFB_FORBIDDEN', '请先在本机登录 DSH。')
  const { host, origin, 'sec-fetch-site': site, 'user-agent': agent } = req.headers
  return {
    key: createHash('sha256').update(cookie).digest('hex'),
    request: { socket: req.socket, method: req.method, url: req.url,
      headers: { host, origin, 'sec-fetch-site': site, 'user-agent': agent, cookie } },
  }
}

function browserSource(req: IncomingMessage, server: WebServer) {
  const host = req.headers.host
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/u.test(host)) return false
  try {
    const origin = new URL(server.getOrigin())
    const source = new URL(origin.protocol + '//' + host)
    return loopback(origin.hostname) && loopback(source.hostname) && source.port === origin.port &&
      typeof req.socket.remoteAddress === 'string' && loopback(req.socket.remoteAddress) &&
      !req.headers.forwarded && !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host'] &&
      req.headers['sec-fetch-site'] !== 'cross-site'
  } catch { return false }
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
  if (!Array.isArray(value) || value.length > 25) return invalid()
  const result = value.map((entry) => {
    const edit = object(entry)
    return { id: uid(edit.id), selected: boolean(edit.selected), target: optional(edit.target), privateName: boolean(edit.privateName) }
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

function preview(plan: Plan, offset: number, limit: number, view: unknown) {
  const { operations, ...summary } = plan
  const filtered = view === 'conflicts' ? operations.filter((op) => op.conflict) :
    view === 'selected' ? operations.filter((op) => op.selected) : operations
  const page = filtered.slice(offset, offset + limit)
  const last = page.at(-1)
  const past = last ? operations.indexOf(last) + 1 : 0
  const nextConflictOffset = operations.slice(past).some((op) => op.conflict)
    ? operations.slice(0, past).filter((op) => op.conflict).length : null
  return {
    ...summary, ...summarizePlan(operations), filteredTotal: filtered.length, filtered: summarizePlan(filtered), nextConflictOffset,
    operations: page.map(({ fingerprint: _private, parents: _pins, ...op }) => op),
  }
}

async function dispatch(butler: Butler, args: Record<string, unknown>, owner: Session, signal: AbortSignal) {
  const action = string(args.action, 32)
  const offset = integer(args.offset, 0, 100_000)
  const limit = integer(args.limit, 25, 100)
  const planPage = (plan: Plan) => preview(plan, offset, Math.min(limit, 25), args.view)
  const privacyLevel = () => args.aiPrivacy === undefined ? undefined : integer(args.aiPrivacy, 0, 3) as PrivacyLevel

  switch (action) {
    case 'roots':
      return { roots: (butler.roots() as Root[]).map((root) => ({ ...root, aiPrivacy: privacy(root) })),
        writable: canMove(), excludedNames, retention: butler.config.historyRetentionDays, maxDepth: butler.config.maxDepth,
        ai: butler.config.enableAI ? { host: new URL(butler.config.aiEndpoint).host, model: butler.config.aiModel } : null }
    case 'root-add': {
      try {
        return butler.authorize(string(args.path), integer(args.maxDepth, butler.config.maxDepth, butler.config.maxDepth),
          strings(args.exclude), boolean(args.shareMetadata), boolean(args.allowWrite), privacyLevel())
      } catch (error) {
        if (errorCode(error) === 'SFB_INVALID_ARGUMENT') throw new ButlerError('SFB_INVALID_CONFIG', '目录设置格式无效。')
        throw error
      }
    }
    case 'root-impact': return butler.impact(uid(args.rootId))
    case 'root-update': {
      const rootId = uid(args.rootId)
      try {
        return butler.updateRoot(rootId, { expectedRevision: optional(args.expectedRevision),
          maxDepth: args.maxDepth === undefined ? undefined : integer(args.maxDepth, 0, butler.config.maxDepth),
          exclude: args.exclude === undefined ? undefined : strings(args.exclude),
          shareMetadata: args.shareMetadata === undefined ? undefined : boolean(args.shareMetadata),
          allowWrite: args.allowWrite === undefined ? undefined : boolean(args.allowWrite), aiPrivacy: privacyLevel(),
        })
      } catch (error) {
        if (errorCode(error) === 'SFB_INVALID_ARGUMENT') throw new ButlerError('SFB_INVALID_CONFIG', '目录设置格式无效。')
        throw error
      }
    }
    case 'root-revoke': return { revoked: butler.revoke(uid(args.rootId)) }
    case 'root-capability': return butler.rootCapability(uid(args.rootId))
    case 'root-reauthorize': return butler.reauthorizeRestoredRoot(uid(args.rootId))
    case 'overview': return butler.overview(uid(args.rootId))
    case 'scan': return butler.startScan(uid(args.rootId), {
      includeHidden: boolean(args.includeHidden), recursive: boolean(args.recursive, true),
    })
    case 'scan-cancel': return { requested: butler.cancelScan(uid(args.scanId)) }
    case 'scan-status': {
      const scanId = uid(args.scanId)
      const status = butler.status(scanId, false, offset, limit)
      if (!['completed', 'partial'].includes(status.status)) return status
      return { ...status, ...butler.searchFacets(scanId) }
    }
    case 'classify': return butler.classifications(uid(args.scanId), offset, limit, false,
      args.mode === 'content' ? 'content' : 'rules')
    case 'ai-cancel': return butler.cancelAI(owner.id, uid(args.token))
    case 'ai-preview': return butler.aiPreview(owner.id, uid(args.scanId), uid(args.fileId), integer(args.level, 0, 3) as PrivacyLevel)
    case 'ai': return butler.aiSuggestion(uid(args.scanId), uid(args.fileId), integer(args.level, 0, 3) as PrivacyLevel, signal,
      owner.id, optional(args.token) ?? '')
    case 'duplicates-start': return butler.startDuplicates(owner.id, uid(args.scanId), integer(args.minSize, 0, Number.MAX_SAFE_INTEGER))
    case 'duplicates-status': return butler.duplicateStatus(owner.id, uid(args.jobId))
    case 'duplicates-cancel': return butler.duplicateStatus(owner.id, uid(args.jobId), true)
    case 'duplicates-page': return butler.duplicatePage(owner.id, uid(args.jobId), offset, limit, optional(args.groupId),
      integer(args.pathOffset, 0, 100_000))
    case 'duplicates-report': {
      const jobId = uid(args.jobId)
      butler.duplicateExport(owner.id, jobId)
      owner.duplicateReport = { ticket: randomBytes(24).toString('base64url'), jobId, expiresAt: Date.now() + 60_000 }
      return { url: `${webPath}/duplicates-report?ticket=${owner.duplicateReport.ticket}` }
    }
    case 'duplicates-quarantine': {
      let groupId: string | undefined
      if (args.groupId !== undefined) {
        if (typeof args.groupId !== 'string' || !/^[0-9a-f]{24}$/u.test(args.groupId)) return invalid()
        groupId = args.groupId
      }
      return planPage(await butler.duplicateQuarantinePlan(owner.id, uid(args.jobId), groupId))
    }
    case 'search': {
      const sort = args.sort === undefined ? 'path_asc' : string(args.sort, 24)
      if (!SEARCH_SORTS.includes(sort as SearchSort)) return invalid()
      return butler.search(uid(args.scanId), { ...filters(args as Filters), offset, limit, sort: sort as SearchSort })
    }
    case 'plan': {
      const mode = string(args.mode ?? 'category')
      if (mode !== 'category' && mode !== 'rename' && mode !== 'combined') return invalid()
      const scanId = uid(args.scanId)
      if (!args.scope) throw new ButlerError('SFB_SCOPE_CHANGED', '请刷新并确认预览范围。')
      const scope = object(args.scope) as unknown as Scope
      if (!scope.filters || typeof scope.filters !== 'object' || Array.isArray(scope.filters)) return invalid()
      if (!boolean(args.confirmPartial) && butler.status(scanId).status === 'partial') {
        throw new ButlerError('SFB_SCOPE_CHANGED', '请确认仅预览本次扫描已读取的文件。')
      }
      return planPage(await butler.createPlan(scanId, { scope,
        mode, extension: optional(args.extension), relativeDirectory: optional(args.relativeDirectory),
        dateSource: args.dateSource === 'capture' ? 'capture' : args.dateSource === 'document' ? 'document' : 'modified',
        subcategory: optional(args.subcategory),
        classificationMode: args.classificationMode === 'content' ? 'content' : 'rules',
        renameTemplate: optional(args.renameTemplate),
      }, false, signal))
    }
    case 'plan-detail': return planPage(butler.planDetail(uid(args.planId)))
    case 'plan-edit': return planPage(butler.operations.edit(uid(args.planId), string(args.digest, 64), edits(args.edits)))
    case 'plan-discard': return butler.operations.discard(uid(args.planId), string(args.digest, 64))
    case 'plan-select': return planPage(butler.operations.selectAll(uid(args.planId), string(args.digest, 64), boolean(args.selected)))
    case 'approve': return butler.operations.approve(uid(args.planId), string(args.digest, 64), owner.id)
    case 'receipt': return butler.operations.receipt(uid(args.planId), string(args.digest, 64), string(args.token, 80), owner.id)
    case 'execute': return butler.operations.start(uid(args.planId), string(args.digest, 64), string(args.token, 80), owner.id)
    case 'history': {
      const kind = args.kind === undefined || args.kind === '' ? undefined : string(args.kind, 16)
      if (kind !== undefined && kind !== 'organize' && kind !== 'undo') return invalid()
      return butler.history(offset, limit, args.rootId === undefined ? undefined : uid(args.rootId), false, kind)
    }
    case 'batch': return butler.batch(uid(args.batchId), offset, limit)
    case 'report': {
      const batch = butler.operations.batch(uid(args.batchId))
      if (!batch.finishedAt) throw new ButlerError('SFB_BUSY', '批次结束后可以导出报告。', true)
      owner.report = { ticket: randomBytes(24).toString('base64url'), batchId: batch.id, expiresAt: Date.now() + 60_000 }
      return { url: `${webPath}/report?ticket=${owner.report.ticket}` }
    }
    case 'batch-cancel': return { requested: butler.operations.cancel(uid(args.batchId)) }
    case 'reconcile': return butler.operations.reconcile(uid(args.batchId))
    case 'recovery-count': return butler.pendingCount()
    case 'recovery': return butler.recovery(offset, limit, boolean(args.processed))
    case 'recovery-abandon': return butler.operations.abandon(uid(args.id), integer(args.version, 0, Number.MAX_SAFE_INTEGER), owner.id)
    case 'recovery-observe': return butler.operations.observeManual(uid(args.id), owner.id)
    case 'recovery-close': {
      if (!boolean(args.checked) || !boolean(args.confirmed)) return invalid()
      return butler.operations.closeManual(uid(args.id), owner.id, uid(args.token))
    }
    case 'recovery-detail': return butler.operations.inspect(uid(args.batchId), offset, limit)
    case 'recovery-retry': return planPage(butler.operations.retryPreview(uid(args.batchId)))
    case 'undo': return planPage(butler.undoPreview(uid(args.batchId)))
    case 'capacity': return butler.capacity(uid(args.rootId))
    case 'index-clean': {
      if (!boolean(args.confirmed)) return invalid()
      return butler.cleanIndex(uid(args.rootId), uid(args.scanId), args.generation === null ? null : uid(args.generation))
    }
    case 'database': return butler.database()
    case 'database-backup': return butler.backup()
    case 'database-verify': return butler.verifyBackup(string(args.name, 120))
    case 'cleanup': return { deleted: butler.operations.cleanup() }
    case 'rules': return butler.ruleSettings()
    case 'rules-preview': return butler.previewRule(uid(args.rootId), args.rule)
    case 'rules-save': {
      if (!args.expectedRevision) throw new ButlerError('SFB_RULES_STALE', '请刷新并重新核对规则。')
      butler.setRules(args.rules, string(args.expectedRevision, 64))
      return butler.ruleSettings()
    }
    default: return invalid()
  }
}

async function* reportJson(service: Butler, batch: Batch) {
  yield JSON.stringify(batch).slice(0, -1) + ',"entries":['
  let separator = ''
  for (const page of service.reportEntries(batch.id)) {
    yield separator + page.map((entry) => JSON.stringify(entry)).join(',')
    separator = ','
  }
  yield ']}\n'
}

export function registerWeb(ctx: Context, service: Butler | { path: string; error: ButlerError }) {
  ctx.inject(['webServer', 'connection'], (host) => {
    // DSH 0.3 splits credential verification into a separate Cordis service.
    // Calling admit() requires that service in the caller's injection scope.
    if ('isTrustedRequest' in (host as Context & { connection: Connection }).connection) {
      host.inject(['connection.authentication'], mount)
    } else mount(host)
  })

  function mount(scope: Context) {
    const { webServer: server, connection } = scope as Context & { webServer: WebServer; connection: Connection }
    const sessions = new Map<string, Session>()
    const expire = (key: string) => {
      const session = sessions.get(key)
      if (!session) return
      sessions.delete(key)
      session.controller.abort()
      delete session.report
      delete session.duplicateReport
      if (service instanceof Butler) service.expireOwner(session.id)
    }
    let lastPeer = connection.browserPeer
    const pruneSessions = () => {
      const now = Date.now()
      for (const [key, session] of sessions) {
        if (session.expiresAt <= now) expire(key)
        else {
          if (session.report && session.report.expiresAt <= now) delete session.report
          if (session.duplicateReport && session.duplicateReport.expiresAt <= now) delete session.duplicateReport
        }
      }
    }
    const touchSession = (browser: string, session: Session) => {
      sessions.delete(browser)
      sessions.set(browser, session)
    }
    scope.effect(() => {
      const timer = setInterval(pruneSessions, 10_000).unref()
      return () => { clearInterval(timer); for (const key of sessions.keys()) expire(key) }
    })
    const register = (path: string, handler: (req: IncomingMessage, res: ServerResponse, browser: string,
      peer: Peer, recheck: () => boolean) => void | Promise<void>) =>
      scope.effect(() => server.register({
        kind: 'exact', path, auth: 'required',
        async handler(req, res, routePeer) {
          try {
            if (!browserSource(req, server)) throw new ButlerError('SFB_FORBIDDEN', '来源或地址无效。')
            const { key: browser, request } = browserLogin(req, server, !!routePeer)
            if (lastPeer !== connection.browserPeer) {
              for (const key of sessions.keys()) expire(key)
              lastPeer = connection.browserPeer
            }
            const peer = 'isTrustedRequest' in connection ? routePeer : connection.browserPeer
            const recheck = () => {
              const admission = connection.admit(request)
              return peer?.principal.kind === 'owner' && !peer.signal?.aborted &&
                !('rejection' in admission) && admission.peer === peer && lastPeer === connection.browserPeer
            }
            if (!peer || !recheck()) {
              expire(browser)
              throw new ButlerError('SFB_FORBIDDEN', '此界面仅供本机 DSH 所有者访问。')
            }
            await handler(req, res, browser, peer, recheck)
          } catch (error) {
            if (res.headersSent || res.destroyed) return
            const failure = stateFailure(error) ?? error
            const code = errorCode(failure)
            const [category, hint] = errorAdvice[code] ?? ['request', '请检查操作条件。']
            const status = code === 'SFB_BUSY' ? 503 :
              ['SFB_FORBIDDEN', 'SFB_ROOT_NOT_AUTHORIZED', 'SFB_READ_ONLY_ROOT', 'SFB_AI_PRIVACY', 'SFB_APPROVAL_REQUIRED'].includes(code) ? 403 :
              /_STALE$|_SCOPE_CHANGED$|_PLAN_MISMATCH$/u.test(code) ? 409 :
              failure instanceof ButlerError && !code.startsWith('SFB_STATE_') ? 400 : 500
            json(res, status, {
              error: { code, category, hint, retryable: failure instanceof ButlerError && failure.retryable,
                message: failure instanceof ButlerError ? failure.message : '处理文件管家请求失败。' },
            })
          }
        },
      }))
    const style = `<link rel="stylesheet" href="${webPath}/entry.css">`
    const link = `<a class="sfb-dsh-entry" href="${webPath}">智能文件管家</a>`
    if ('isTrustedRequest' in connection) {
      // Desktop receives the structured index rows, not the rendered HTML.
      type Row = { kind: 'html'; placement: 'head' | 'body'; html: string }
      const events = scope as Context & { on(name: 'webserver/index-inject', fn: (rows: Row[], peer: Peer) => void): void }
      events.on('webserver/index-inject', (rows, peer) => {
        if (peer?.principal.kind !== 'owner' || !loopback(new URL(server.getOrigin()).hostname)) return
        rows.push({ kind: 'html', placement: 'head', html: style }, { kind: 'html', placement: 'body', html: link })
      })
    } else if (typeof server.tapIndex === 'function') scope.effect(() => server.tapIndex!((html) => {
      if (!loopback(new URL(server.getOrigin()).hostname)) return html
      return html.replace('</head>', style + '</head>').replace('</body>', link + '</body>')
    }))
    const html = readFileSync(new URL('index.html', uiDirectory), 'utf8')
    register(webPath, (req, res, browser) => {
      if (req.method !== 'GET') return send(res, 405, 'text/plain', '')
      const existing = sessions.get(browser)
      const session = existing && existing.expiresAt > Date.now() ? existing :
        { controller: new AbortController(), id: randomUUID(), nonce: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 8 * 3_600_000 }
      pruneSessions()
      if (sessions.size >= 128 && !sessions.has(browser)) expire(sessions.keys().next().value!)
      touchSession(browser, session)
      send(res, 200, 'text/html; charset=utf-8', html.replace('SFB_BROWSER_NONCE', session.nonce))
    })
    for (const [name, type] of [['app.js', 'text/javascript'], ['style.css', 'text/css'], ['entry.css', 'text/css']] as const) {
      const asset = readFileSync(new URL(name, uiDirectory))
      register(`${webPath}/${name}`, (req, res) => {
        if (req.method !== 'GET') return send(res, 405, 'text/plain', '')
        send(res, 200, `${type}; charset=utf-8`, asset)
      })
    }
    register(`${webPath}/api`, async (req, res, browser, peer, recheck) => {
      if (req.method !== 'POST') return send(res, 405, 'text/plain', '')
      const session = sessions.get(browser)
      if (!session || session.expiresAt <= Date.now() ||
          !equalSecret(req.headers['x-sfb-nonce'], session.nonce) || !browserPost(req, server)) {
        if (session && session.expiresAt <= Date.now()) expire(browser)
        throw new ButlerError('SFB_FORBIDDEN', '浏览器会话已变化，请刷新页面并重新审阅。')
      }
      touchSession(browser, session)
      const controller = new AbortController()
      const disconnect = () => {
        if (!res.writableEnded) controller.abort(new ButlerError('SFB_CANCELLED', '浏览器已取消请求。'))
      }
      res.once('close', disconnect)
      try {
        const args = await body(req)
        if (sessions.get(browser) !== session || session.expiresAt <= Date.now() || !recheck()) {
          expire(browser)
          throw new ButlerError('SFB_FORBIDDEN', '会话已过期，请刷新后重新审阅。')
        }
        const signals = [controller.signal, session.controller.signal]
        if (peer.signal) signals.push(peer.signal)
        const data = service instanceof Butler ? await dispatch(service, args, session,
          AbortSignal.any(signals)) : dispatchDiagnostics(service, args)
        if (peer.signal?.aborted || session.controller.signal.aborted || session.expiresAt <= Date.now()) throw new ButlerError('SFB_FORBIDDEN', '会话已过期，请刷新后重新审阅。')
        if (!res.destroyed) json(res, 200, { data })
      } finally {
        res.off('close', disconnect)
      }
    })
    if (service instanceof Butler) register(`${webPath}/report`, async (req, res, browser, peer) => {
      if (req.method !== 'GET') return send(res, 405, 'text/plain', '')
      const session = sessions.get(browser)
      const grant = session?.report
      const ticket = new URL(req.url ?? '', server.getOrigin()).searchParams.get('ticket')
      if (!session || session.expiresAt <= Date.now() || !grant || grant.expiresAt <= Date.now() ||
          req.headers['sec-fetch-site'] !== 'same-origin' || !equalSecret(ticket, grant.ticket)) {
        throw new ButlerError('SFB_FORBIDDEN', '报告链接已失效，请重新导出。')
      }
      delete session.report
      touchSession(browser, session)
      const batch = service.operations.batch(grant.batchId)
      res.writeHead(200, { ...defaultHeaders, 'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="smart-file-${batch.id}.json"` })
      const signal = peer.signal ? AbortSignal.any([peer.signal, session.controller.signal]) : session.controller.signal
      await pipeline(reportJson(service, batch), res, { signal })
    })
    if (service instanceof Butler) register(`${webPath}/duplicates-report`, async (req, res, browser) => {
      if (req.method !== 'GET') return send(res, 405, 'text/plain', '')
      const session = sessions.get(browser)
      const grant = session?.duplicateReport
      const ticket = new URL(req.url ?? '', server.getOrigin()).searchParams.get('ticket')
      if (!session || session.expiresAt <= Date.now() || !grant || grant.expiresAt <= Date.now() ||
          req.headers['sec-fetch-site'] !== 'same-origin' || !equalSecret(ticket, grant.ticket)) {
        throw new ButlerError('SFB_FORBIDDEN', '查重报告链接已失效，请重新导出。')
      }
      delete session.duplicateReport
      touchSession(browser, session)
      const report = service.duplicateExport(session.id, grant.jobId)
      res.writeHead(200, { ...defaultHeaders, 'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="smart-file-duplicates-${report.jobId}.json"` })
      res.end(JSON.stringify(report) + '\n')
    })
  }
}

function dispatchDiagnostics(service: { path: string; error: ButlerError }, args: Record<string, unknown>) {
  switch (args.action) {
    case 'database': return { degraded: true, code: service.error.code, message: service.error.message,
      backups: listBackups(service.path) }
    case 'database-verify': return checkBackup(service.path, string(args.name, 120))
    case 'database-restore': return restoreBackup(service.path, string(args.name, 120))
    default: throw service.error
  }
}
