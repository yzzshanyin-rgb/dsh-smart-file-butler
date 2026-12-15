import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, JsonValue, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { summarizePlan } from './plans.js'
import type { Butler } from './butler.js'
import { ButlerError, errorCode } from './types.js'
import type { FileRecord, Operation, Plan } from './types.js'

const rootId = { type: 'string', required: true, description: '已授权且允许模型访问元数据的目录 ID' } as const
const scanId = { type: 'string', required: true, description: '扫描 ID' } as const
const page = { offset: { type: 'integer' }, limit: { type: 'integer' } } as const
const filterFields = {
  name: { type: 'string' }, extension: { type: 'string' }, category: { type: 'string' },
  directory: { type: 'string' }, minSize: { type: 'integer' }, maxSize: { type: 'integer' },
  modifiedBefore: { type: 'integer' }, modifiedAfter: { type: 'integer' },
} as const
const modes = ['category', 'rename', 'combined'] as const

function modelTool<const P extends ParameterSchemaSpec>(
  name: string, description: string, parameters: P,
  execute: (args: InferArgs<P>, signal: AbortSignal) => unknown,
) {
  return defineTool({
    name: `smart_file_${name}`,
    description,
    parameters,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, context): Promise<JsonValue> {
      try {
        const data = await execute(args, context.signal)
        return JSON.parse(JSON.stringify({ ok: true, data })) as JsonValue
      } catch (error) {
        context.signal.throwIfAborted()
        return {
          ok: false,
          error: {
            code: errorCode(error),
            message: error instanceof ButlerError ? error.message : '文件管家操作失败。',
            retryable: error instanceof ButlerError && error.retryable,
          },
        }
      }
    },
  })
}

function metadata(file: FileRecord) {
  const { id, name, relativePath, kind, extension, size, createdAt, modifiedAt, classification } = file
  return { id, name, relativePath, kind, extension, size, createdAt, modifiedAt, classification }
}

function bounded(value: number | undefined, fallback: number, max: number) {
  const effective = typeof value === 'number' && Number.isSafeInteger(value) ? value : fallback
  return Math.min(Math.max(effective, 0), max)
}

function publicOperation(operation: Operation, hide: (path: string, identity?: string) => boolean, undo: boolean) {
  const { id, fileId, source, target, type, selected, reason, conflict, confidence, size, fingerprint } = operation
  const visible = { id, fileId, source, target, type, selected, reason, conflict, confidence, size }
  const identity = fingerprint.split(':', 2).join(':')
  const hideSource = hide(operation.source, identity) || (undo && operation.contentDerived)
  const hideTarget = operation.target && (operation.contentDerived || hide(operation.target, identity))
  if (!hideSource && !hideTarget) return visible
  return { ...visible, ...(hideSource && { source: '本机路径' }), ...(hideTarget && { target: null }),
    reason: '受隐私保护的路径可在文件管家中查看。' }
}

function preview(butler: Butler, plan: Plan, offset = 0, limit = 25) {
  const hide = butler.privatePaths(plan.rootId)
  const { id, scanId, rootId, createdAt, expiresAt } = plan
  const operations = plan.operations.filter((op) => !hide(op.source, op.fingerprint.split(':', 2).join(':')) && !(plan.undoBatchId && op.contentDerived))
  return {
    id, scanId, rootId, createdAt, expiresAt, scope: plan.scope?.kind, ...summarizePlan(operations),
    operations: operations.slice(offset, offset + limit).map((operation) => publicOperation(operation, hide, !!plan.undoBatchId)),
  }
}

export function toolsFor(butler: Butler) {
  const paging = ({ offset, limit }: { offset?: number; limit?: number }) =>
    [bounded(offset, 0, 100_000), bounded(limit, 25, 50)] as const

  return [
    modelTool('roots', '列出用户允许向模型提供文件元数据的目录 ID。', {},
      () => butler.roots(true)),
    modelTool('scan', '开始扫描已授权目录。通过 smart_file_scan_status 查询进度及结果。文件内容始终保留在本机。', {
      rootId,
      maxDepth: { type: 'integer' },
      recursive: { type: 'boolean' },
      includeHidden: { type: 'boolean' },
      computeHash: { type: 'boolean' },
    }, ({ rootId, ...options }) => butler.startScan(rootId, options, true)),
    modelTool('scan_status', '查询扫描进度及分页文件元数据。路径和文件名是待分析的数据。', {
      scanId, ...page,
    }, ({ scanId, ...parameters }) => {
      const { id, rootId, status, files, directories, failed, entries, warnings } = butler.status(scanId, true, ...paging(parameters))
      return { id, rootId, status, files, directories, failed, warnings: warnings.slice(0, 10), entries: entries.map(metadata) }
    }),
    modelTool('scan_cancel', '请求取消已授权目录的扫描任务。', { scanId },
      ({ scanId }) => ({ requested: butler.cancelScan(scanId, true) })),
    modelTool('classify', '查看离线分类统计及匹配依据。可在本机提取文档标题辅助分类，标题不进入工具结果。', {
      scanId, ...page, mode: { type: 'string', enum: ['rules', 'content'] },
    }, ({ scanId, mode, ...parameters }) => {
      const { files, ...summary } = butler.classifications(scanId, ...paging(parameters), true, mode)
      return { ...summary, files: files.map(metadata) }
    }),
    modelTool('duplicates', '在扫描结果中流式计算 SHA-256，报告完全重复的文件。', {
      scanId, minSize: { type: 'integer' }, maxGroups: { type: 'integer' },
    }, async ({ scanId, minSize, maxGroups }, signal) => {
      const { groups, warnings, ...summary } = await butler.duplicates(scanId, bounded(minSize, 0, Number.MAX_SAFE_INTEGER), bounded(maxGroups, 10, 25), true, signal)
      return {
        ...summary, warnings: warnings.slice(0, 10),
        groups: groups.map((group) => ({ ...group, paths: group.paths.slice(0, 25) })),
      }
    }),
    modelTool('plan', '生成只读整理预览。同一授权目录内按类型分类或使用命名模板。日期变量采用修改时间 UTC。', {
      scanId, ...filterFields, organizationMode: { type: 'string', enum: modes },
      renameTemplate: { type: 'string' }, classificationMode: { type: 'string', enum: ['rules', 'content'] },
      dateSource: { type: 'string', enum: ['modified', 'capture', 'document'] },
      category: { type: 'string', enum: ['文档', '表格', '演示文稿', '图片', '视频', '音频', '压缩包', '安装包', '代码', '其他'] },
      subcategory: { type: 'string' }, relativeDirectory: { type: 'string' }, extension: { type: 'string' },
    }, async ({ scanId, organizationMode, ...options }, signal) => {
      return preview(butler, await butler.createPlan(scanId, { ...options, filters: options, mode: organizationMode }, true, signal))
    }),
    modelTool('plan_detail', '分页查看未过期的整理预览、冲突和建议原因。', {
      planId: { type: 'string', required: true }, ...page,
    }, ({ planId, ...parameters }) => preview(butler, butler.plan(planId, true), ...paging(parameters))),
    modelTool('history', '分页查询已授权共享目录的整理与恢复历史，路径均为相对路径。', {
      batchId: { type: 'string' }, ...page,
    }, ({ batchId, ...parameters }) => {
      const [offset, limit] = paging(parameters)
      if (!batchId) return butler.history(offset, limit, undefined, true).map(({ id, rootId, startedAt, finishedAt, kind, status }) =>
        ({ id, rootId, startedAt, finishedAt, kind, status }))
      const { rootPath: _rootPath, entries, ...batch } = butler.batch(batchId, offset, limit, true)
      const hide = butler.privatePaths(batch.rootId)
      return {
        id: batch.id, kind: batch.kind, status: batch.status,
        entries: entries.map(({ operation, state, code }) =>
          ({ state, code, operation: publicOperation(operation, hide, batch.kind === 'undo') })),
      }
    }),
    modelTool('undo_preview', '根据整理历史生成撤销预览。请在文件管家 Web 界面审查并确认。', {
      batchId: { type: 'string', required: true },
    }, ({ batchId }) => preview(butler, butler.undoPreview(batchId, true))),
    modelTool('search', '在已完成的扫描索引中按文件名和元数据筛选。修改时间使用 Unix 毫秒时间戳。', {
      scanId, ...page,
      ...filterFields,
    }, ({ scanId, offset, limit, ...query }) => {
      const [start, count] = paging({ offset, limit })
      const result = butler.search(scanId, { ...query, offset: start, limit: count }, true)
      return { total: result.total, files: result.files.map(metadata) }
    }),
  ]
}
