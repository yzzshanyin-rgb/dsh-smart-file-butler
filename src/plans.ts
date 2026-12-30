import { digest, ruleActionDigest, rulesRevision } from './scope.js'
import { randomUUID } from 'node:crypto'
import { dirname, posix } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { contentClassification, directoryFor, documentDate, matches, rename, validateDirectoryTemplate, validateTemplate } from './classification.js'
import { parts } from './guard.js'
import type { Guard } from './guard.js'
import { ButlerError, errorCode } from './types.js'
import type { FileRecord, Operation, Plan, PlanOptions, Root, Rule, Scan } from './types.js'

const collisionKey = (value: string) => value.normalize('NFC').toLowerCase()
const directoryName = (path: string) => dirname(path) === '.' ? '' : dirname(path)
export function summarizePlan(operations: Operation[]) {
  let moves = 0, renames = 0, unselectedCount = 0, blockedCount = 0, conflicts = 0, totalBytes = 0
  for (const op of operations) {
    if (op.type === 'SKIP') { blockedCount++; if (op.conflict) conflicts++ }
    else if (!op.selected) unselectedCount++
    else {
      totalBytes += op.size
      if (op.type === 'MOVE') moves++
      else renames++
    }
  }
  return { moves, renames, conflicts, totalBytes, total: operations.length, listedCount: operations.length,
    selectedCount: moves + renames, operationCount: moves + renames, skipped: blockedCount, unselectedCount, blockedCount }
}

type TargetEntry = { name: string; kind: 'directory' | 'file' | 'other' }

export class Targets {
  readonly #cache = new Map<string, Map<string, TargetEntry[]>>()
  readonly #reserved = new Map<string, { path: string; directory: boolean }>()

  constructor(readonly guard: Guard, readonly root: Root) {}

  check(target: string): string | undefined {
    let directory = ''
    const components = parts(target)
    for (const [index, name] of components.entries()) {
      const matches = this.children(directory).get(collisionKey(name))
      if (!matches?.length) return
      if (index === components.length - 1) return 'SFB_TARGET_EXISTS'
      if (matches.length !== 1 || matches[0]!.name.normalize('NFC') !== name.normalize('NFC')) return 'SFB_PARENT_CHANGED'
      if (matches[0]!.kind === 'file') return 'SFB_TARGET_EXISTS'
      directory = posix.join(directory, name)
    }
  }

  plannedConflict(target: string) {
    const components = parts(target)
    let path = ''
    for (const [index, name] of components.entries()) {
      path = posix.join(path, name)
      const reserved = this.#reserved.get(collisionKey(path))
      if (!reserved) return
      if (index === components.length - 1) return 'leaf'
      if (!reserved.directory || reserved.path !== path) return 'ancestor'
    }
  }

  reserve(target: string) {
    const components = parts(target)
    let path = ''
    for (const [index, name] of components.entries()) {
      path = posix.join(path, name)
      this.#reserved.set(collisionKey(path), { path, directory: index < components.length - 1 })
    }
  }

  private children(path: string) {
    const saved = this.#cache.get(path)
    if (saved) return saved
    let entries
    try { entries = this.guard.list(this.root, path, 100_000) } catch (error) {
      if (error instanceof ButlerError || errorCode(error) !== 'SFB_INTERNAL_ERROR') throw error
      throw new ButlerError('SFB_TARGET_UNVERIFIED', '未能完整读取目标目录，暂无法确认冲突。', true)
    }
    if (entries.truncated) {
      throw new ButlerError('SFB_TARGET_UNVERIFIED', '目标目录过大，暂无法确认冲突。')
    }
    const names = new Map<string, TargetEntry[]>()
    for (const [name, kind] of entries) {
      if (kind === 'error') throw new ButlerError('SFB_TARGET_UNVERIFIED', '目标目录包含无法识别的路径。')
      const key = collisionKey(name)
      const same = names.get(key) ?? []
      same.push({ name, kind })
      names.set(key, same)
    }
    this.#cache.set(path, names)
    return names
  }
}

function skip(operation: Operation, reason: string, conflict?: string): Operation {
  return { ...operation, selected: false, type: 'SKIP', reason, ...(conflict ? { conflict } : {}) }
}

function proposal(root: Root, file: FileRecord, rules: Rule[], options: PlanOptions, sequence: number, guard: Guard, targets: Targets): Operation {
  const operation: Operation = {
    id: randomUUID(), fileId: file.id, source: file.relativePath, target: null,
    type: 'SKIP', reason: file.classification?.reason ?? '', confidence: file.classification?.confidence ?? 0,
    fingerprint: file.fingerprint, size: file.size, selected: false,
  }
  if (options.extension && file.extension !== options.extension.replace(/^\./u, '').toLowerCase()) {
    return skip(operation, '超出本次预览的文件类型。')
  }
  try {
    guard.verify(root, file)
    const captures = options.dateSource === 'capture'
    const needsTitle = options.classificationMode === 'content' || options.dateSource === 'document' ||
      options.subcategory || options.renameTemplate?.includes('{title}') ||
      rules.some((rule) => rule.enabled !== false && rule.action.rename?.includes('{title}'))
    if (captures || needsTitle) {
      const { title, captureDate } = guard.metadata(root, file)
      file = { ...file, title, captureDate, documentDate: documentDate(title) }
      if (options.classificationMode === 'content' || options.subcategory) file.classification = contentClassification(file)
    }
    if ((options.category && options.category !== file.classification?.category) ||
        (options.subcategory && options.subcategory !== file.classification?.subcategory)) {
      return skip(operation, '超出本次预览的文件分类。')
    }
    const hits = rules.filter((rule) => matches(file, rule))
    const first = hits[0]
    if (first && hits.some((rule) => rule.priority === first.priority && ruleActionDigest(rule.action) !== ruleActionDigest(first.action))) {
      return skip(operation, `同优先级规则动作冲突（${hits.filter((rule) => rule.priority === first.priority).map((rule) => rule.name).join('、')}）。`, 'SFB_RULE_CONFLICT')
    }
    if (first?.action.skip) return skip(operation, `规则「${first.name}」要求保留原位置。`)

    const category = first?.action.category ?? file.classification?.category ?? '其他'
    const template = first?.action.rename ?? options.renameTemplate
    const mode = options.mode ?? 'category'
    let directory = options.relativeDirectory ?? first?.action.directory
    const reason = first ? `规则「${first.name}」${hits.length > 1 ? '优先于其他匹配规则' : ''}` : operation.reason
    if (directory === undefined) {
      if (mode !== 'rename' && category !== '其他') {
        const subcategory = !first && file.classification?.subcategory
        directory = subcategory ? posix.join(category, subcategory) : category
      }
      else if (template || mode === 'rename') directory = directoryName(file.relativePath)
      else return skip(operation, '文件类型未知，保留原位置。')
    }
    const dateVariable = /\{(?:year|month|date)\}/u
    const usesDate = dateVariable.test(directory) || dateVariable.test(template ?? '')
    const privateIndex = options.dateSource === 'document' ? directory.split('/').findIndex((part) => dateVariable.test(part)) : -1
    directory = directoryFor(directory, file, category, options.dateSource)
    if (template?.includes('{title}') || (options.dateSource === 'document' && usesDate)) {
      operation.contentDerived = true
      if (privateIndex >= 0) operation.privateDirectory = directory.split('/').slice(0, privateIndex + 1).join('/')
    }
    const budget = Math.min(255, 1022 - Buffer.byteLength(posix.join(root.path, directory).normalize('NFD')))
    const format = (suffix = '') => rename(file, template!, category, sequence, options.dateSource, suffix, budget)
    const name = template ? format() : file.name
    const target = directory ? `${directory}/${name}` : name
    if (target === file.relativePath) return skip(operation, '已处于目标位置。')

    const identifyTarget = (candidate: string) => {
      parts(candidate, true)
      if (guard.excluded(root, candidate, true)) {
        throw new ButlerError('SFB_PATH_ESCAPE', '目标位于排除目录。')
      }
      return targets.check(candidate)
    }
    const baseTarget = target
    operation.target = baseTarget
    const existing = identifyTarget(baseTarget)
    if (existing) return skip(operation, existing === 'SFB_PARENT_CHANGED' ? '父目录的实际拼写不同，请核对。' : '目标名称已被占用。', existing)
    const proposed = targets.plannedConflict(baseTarget)
    if (proposed === 'ancestor' || (proposed === 'leaf' && !template)) {
      return skip(operation, '目标与同一计划中的其他文件或目录冲突。', 'SFB_TARGET_EXISTS')
    }
    let candidate = baseTarget
    if (proposed === 'leaf') {
      let number = 2
      for (; number <= 1000; number++) {
        candidate = posix.join(directory, format(`_${number}`))
        if (!targets.plannedConflict(candidate) && !identifyTarget(candidate)) break
      }
      if (number > 1000) return skip(operation, '无法分配唯一的文件名。', 'SFB_TARGET_EXISTS')
    }
    operation.parents = guard.preflight(root, operation.source, candidate)
    targets.reserve(candidate)
    return {
      ...operation, target: candidate, selected: true,
      type: directoryName(candidate) === directoryName(file.relativePath) ? 'RENAME' : 'MOVE',
      reason: usesDate
        ? `${reason}；日期取自${options.dateSource === 'capture' ? '图片拍摄元数据' :
          options.dateSource === 'document' ? '文档标题' : '文件修改时间（UTC）'}`
        : reason,
    }
  } catch (error) {
    return skip(operation, error instanceof ButlerError ? error.message : '无法校验文件或目标目录。', errorCode(error))
  }
}

export async function planFor(
  guard: Guard, root: Root, scan: Scan, files: FileRecord[], rules: Rule[],
  options: PlanOptions, ttl: number, check: () => void,
): Promise<Plan> {
  if (options.renameTemplate !== undefined) validateTemplate(options.renameTemplate)
  if (options.relativeDirectory !== undefined) {
    validateDirectoryTemplate(options.relativeDirectory)
    if (guard.excluded(root, options.relativeDirectory, true)) {
      throw new ButlerError('SFB_PATH_ESCAPE', '目标目录位于排除范围。')
    }
  }
  if (options.mode === 'rename' && !options.renameTemplate && !rules.some((rule) => rule.enabled !== false && rule.action.rename)) {
    throw new ButlerError('SFB_INVALID_TEMPLATE', '重命名需要模板或已启用的重命名规则。')
  }

  const targets = new Targets(guard, root)
  const operations: Operation[] = []
  for (const [index, file] of files.entries()) {
    if (index % 64 === 0) {
      await setImmediate()
      check()
    }
    operations.push(proposal(root, file, rules, options, index + 1, guard, targets))
  }
  check()
  const createdAt = Date.now()
  const content = {
    id: randomUUID(), rootId: root.id, scanId: scan.id, ruleVersion: rulesRevision(rules),
    scope: options.scope, rootRevision: root.revision, options: { ...options, scope: undefined },
    createdAt, expiresAt: createdAt + ttl * 1000,
    operationCount: operations.filter((operation) => operation.selected).length,
    totalBytes: operations.reduce((total, operation) => total + (operation.selected ? operation.size : 0), 0),
    warnings: scan.status === 'partial' ? ['扫描结果不完整，本预览仅包含已成功读取的文件。'] : [],
    operations,
  }
  return { ...content, digest: digest(content) }
}

export interface PlanEdit {
  id: string
  selected: boolean
  target?: string
  privateName?: boolean
}

export function sealPlan(content: Omit<Plan, 'digest'>): Plan {
  return { ...content, digest: digest(content) }
}

export function editPlan(guard: Guard, root: Root, plan: Plan, edits: PlanEdit[]): Plan {
  const changes = new Map(edits.map((edit) => [edit.id, edit]))
  const targets = new Targets(guard, root)
  const operations = plan.operations.map((operation): Operation => {
    const edit = changes.get(operation.id)
    if (!edit && !operation.selected) return operation
    if (edit) changes.delete(edit.id)
    const target = edit?.target ?? operation.target
    const wanted = edit?.selected ?? operation.selected
    if (!wanted) return { ...operation, selected: false }
    if (!target || target === operation.source) {
      return skip(operation, '未选择不同的目标位置。')
    }
    const candidate = { ...operation, target, ...(edit?.privateName ? { contentDerived: true } : {}) }
    try {
      parts(target, !plan.undoBatchId)
      if (guard.excluded(root, target, true)) {
        throw new ButlerError('SFB_PATH_ESCAPE', '目标位于排除目录。')
      }
      if (guard.status(root, operation.source) !== operation.fingerprint) {
        throw new ButlerError('SFB_FILE_CHANGED', '源文件已变化，请重新扫描。', true)
      }
      const collision = targets.check(target) || targets.plannedConflict(target)
      if (collision) return skip(candidate, '目标路径冲突。', collision === 'SFB_PARENT_CHANGED' ? collision : 'SFB_TARGET_EXISTS')
      candidate.parents = guard.preflight(root, operation.source, target)
      targets.reserve(target)
      const { conflict: _conflict, ...clean } = candidate
      return {
        ...clean, selected: true,
        type: directoryName(target) === directoryName(operation.source) ? 'RENAME' : 'MOVE',
        reason: edit?.target !== undefined ? '用户调整的目标路径' : clean.reason,
      }
    } catch (error) {
      return skip(candidate, error instanceof ButlerError ? error.message : '无法验证目标路径。', errorCode(error))
    }
  })
  if (changes.size) throw new ButlerError('SFB_PLAN_MISMATCH', '操作不属于当前计划。')
  const { digest: _old, ...content } = plan
  return sealPlan({
    ...content, operations,
    operationCount: operations.filter((operation) => operation.selected).length,
    totalBytes: operations.reduce((sum, operation) => sum + (operation.selected ? operation.size : 0), 0),
  })
}
