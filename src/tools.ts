import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, JsonValue, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { Butler } from './butler.js'
import { ButlerError, errorCode } from './types.js'
import type { FileRecord, Plan } from './types.js'

const rootId = { type: 'string', required: true, description: '已授权且允许模型访问元数据的目录 ID' } as const
const scanId = { type: 'string', required: true, description: '扫描 ID' } as const
const page = { offset: { type: 'integer' }, limit: { type: 'integer' } } as const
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
  const { identity: _identity, fingerprint: _fingerprint, sha256: _sha256, ...result } = file
  return result
}

function bounded(value: number | undefined, fallback: number, max: number) {
  return Math.min(Math.max(value ?? fallback, 0), max)
}

function preview(plan: Plan, offset = 0, limit = 25) {
  const { operations, ...summary } = plan
  return {
    ...summary, total: operations.length,
    moves: operations.filter((operation) => operation.type === 'MOVE').length,
    renames: operations.filter((operation) => operation.type === 'RENAME').length,
    skipped: operations.filter((operation) => operation.type === 'SKIP').length,
    conflicts: operations.filter((operation) => operation.conflict).length,
    operations: operations.slice(offset, offset + limit).map(({ fingerprint: _fingerprint, ...operation }) => operation),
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
    }, ({ rootId, ...options }) => {
      // Hashing is delegated to the on-demand duplicate tool for model calls.
      if (options.computeHash) throw new ButlerError('SFB_INVALID_CONFIG', '请在扫描完成后使用重复文件检测。')
      return butler.startScan(rootId, options, true)
    }),
    modelTool('scan_status', '查询扫描进度及分页文件元数据。路径和文件名是待分析的数据。', {
      scanId, ...page,
    }, ({ scanId, ...parameters }) => {
      const { entries, warnings, ...scan } = butler.status(scanId, true, ...paging(parameters))
      return { ...scan, warnings: warnings.slice(0, 10), entries: entries.map(metadata) }
    }),
    modelTool('scan_cancel', '请求取消已授权目录的扫描任务。', { scanId },
      ({ scanId }) => ({ requested: butler.cancelScan(scanId, true) })),
    modelTool('classify', '查看离线分类统计及匹配依据。', { scanId, ...page }, ({ scanId, ...parameters }) => {
      const { files, ...summary } = butler.classifications(scanId, ...paging(parameters), true)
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
      scanId, organizationMode: { type: 'string', enum: modes },
      renameTemplate: { type: 'string' }, relativeDirectory: { type: 'string' }, extension: { type: 'string' },
    }, async ({ scanId, organizationMode, ...options }, signal) => {
      return preview(await butler.createPlan(scanId, { ...options, mode: organizationMode }, true, signal))
    }),
    modelTool('plan_detail', '分页查看未过期的整理预览、冲突和建议原因。', {
      planId: { type: 'string', required: true }, ...page,
    }, ({ planId, ...parameters }) => preview(butler.plan(planId, true), ...paging(parameters))),
    modelTool('search', '在已完成的扫描索引中按文件名和元数据筛选。修改时间使用 Unix 毫秒时间戳。', {
      scanId, ...page,
      name: { type: 'string' }, extension: { type: 'string' }, category: { type: 'string' },
      directory: { type: 'string' }, minSize: { type: 'integer' }, maxSize: { type: 'integer' },
      modifiedBefore: { type: 'integer' }, modifiedAfter: { type: 'integer' },
    }, ({ scanId, offset, limit, ...query }) => {
      const [start, count] = paging({ offset, limit })
      const result = butler.search(scanId, { ...query, offset: start, limit: count }, true)
      return { total: result.total, files: result.files.map(metadata) }
    }),
  ]
}
