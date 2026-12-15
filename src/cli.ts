#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Butler } from './butler.js'
import { settings } from './config.js'
import { excludedNames } from './guard.js'
import { checkBackup, listBackups, restoreBackup, stateDirectory } from './state.js'
import { ButlerError, errorCode } from './types.js'
import type { PlanOptions } from './types.js'

const help = `智能本地文件管家

  authorize <绝对目录> [--max-depth 6] [--exclude "缓存/**"] [--share-metadata] [--allow-write]
  roots
  revoke <目录ID>
  reauthorize <从备份恢复的目录ID>
  scan <目录ID> [--max-depth 6] [--include-hidden] [--hash]
  status <扫描ID> [--offset 0] [--limit 25]
  cancel <扫描ID>
  classify <扫描ID> [--offset 0] [--limit 25]
  duplicates <扫描ID> [--min-size 0] [--limit 25]
  plan <扫描ID> [--mode category|rename|combined] [--template '{date}_{seq}'] [--target 分类目录] [--ext pdf]
  show-plan <计划ID> [--offset 0] [--limit 25]
  search <扫描ID> [--name 关键词] [--directory 子目录] [--ext txt] [--category 文档] [--modified-after 毫秒] [--modified-before 毫秒]
  rules [规则JSON路径] [--expected-revision 当前规则版本]
  backup
  backups
  verify-backup <备份文件名>
  restore-backup <备份文件名>  # 先关闭使用此状态目录的 DSH 和 CLI，再重启核对历史
  defaults

使用 --state-dir 指定和 DSH 插件相同的私有 SQLite 状态目录。
只有使用 --share-metadata 授权的目录可向模型提供文件名和相对路径。
`

const parse = () => parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h' },
    'state-dir': { type: 'string' },
    'max-depth': { type: 'string' },
    exclude: { type: 'string', multiple: true },
    'share-metadata': { type: 'boolean' },
    'allow-write': { type: 'boolean' },
    'include-hidden': { type: 'boolean' },
    hash: { type: 'boolean' },
    offset: { type: 'string' },
    limit: { type: 'string' },
    name: { type: 'string' }, directory: { type: 'string' }, category: { type: 'string' },
    'modified-after': { type: 'string' }, 'modified-before': { type: 'string' },
    'max-size': { type: 'string' }, 'expected-revision': { type: 'string' },
    'min-size': { type: 'string' },
    mode: { type: 'string' },
    template: { type: 'string' },
    target: { type: 'string' },
    ext: { type: 'string' },
  },
})

function int(input: string | undefined) {
  if (input === undefined) return
  const value = Number(input)
  if (!/^\d+$/u.test(input) || !Number.isSafeInteger(value)) {
    throw new ButlerError('SFB_INVALID_CONFIG', '数量及深度参数均需为非负整数。')
  }
  return value
}

function timestamp(input?: string) {
  if (input === undefined) return
  if (!/^-?\d+$/u.test(input) || !Number.isSafeInteger(Number(input))) {
    throw new ButlerError('SFB_INVALID_ARGUMENT', '修改时间必须是整数毫秒值。')
  }
  return Number(input)
}

async function main() {
  let parsed: ReturnType<typeof parse>
  try { parsed = parse() } catch {
    throw new ButlerError('SFB_INVALID_ARGUMENT', '参数无效或缺少参数值。运行 --help 查看使用方式。')
  }
  const { positionals: [command, operand, ...extra], values } = parsed
  const required = () => {
    if (!operand) throw new ButlerError('SFB_INVALID_ARGUMENT', '此命令需要目录路径或 ID。')
    return operand
  }
  if (!command || command === 'help' || values.help) {
    console.log(help)
    return
  }
  if (extra.length) throw new ButlerError('SFB_INVALID_ARGUMENT', '命令参数过多。')
  if (command === 'defaults') {
    const { enableAI, aiEndpoint: _endpoint, aiModel: _model, ...config } = settings()
    console.log(JSON.stringify({ excludedNames, hiddenFiles: false, mode: 'read-only', ...config, enableAI }, null, 2))
    return
  }
  const limit = int(values.limit)
  const offset = int(values.offset) ?? 0
  const config = settings({ stateDir: values['state-dir'] })
  if (command === 'backups' || command === 'restore-backup' || command === 'verify-backup') {
    const dir = stateDirectory(config.stateDir)
    const result = command === 'backups' ? listBackups(dir) : command === 'verify-backup'
      ? checkBackup(dir, required()) : restoreBackup(dir, required())
    console.log(JSON.stringify(result, null, 2))
    return
  }
  const butler = new Butler(config)
  try {
    const query = { name: values.name, extension: values.ext, directory: values.directory, category: values.category,
      minSize: int(values['min-size']), maxSize: int(values['max-size']),
      modifiedAfter: timestamp(values['modified-after']),
      modifiedBefore: timestamp(values['modified-before']) }
    let result: unknown
    switch (command) {
      case 'authorize': result = butler.authorize(required(), int(values['max-depth']), values.exclude, values['share-metadata'], values['allow-write']); break
      case 'roots': result = butler.roots(); break
      case 'revoke': result = { revoked: butler.revoke(required()) }; break
      case 'reauthorize': result = butler.reauthorizeRestoredRoot(required()); break
      case 'scan': {
        const scan = butler.startScan(required(), {
          maxDepth: int(values['max-depth']), includeHidden: values['include-hidden'], computeHash: values.hash,
        })
        const cancel = () => butler.cancelScan(scan.id)
        process.once('SIGINT', cancel)
        try {
          result = await butler.waitForScan(scan.id)
        } finally {
          process.off('SIGINT', cancel)
        }
        break
      }
      case 'status': result = butler.status(required(), false, offset, limit ?? 25); break
      case 'cancel': result = { requested: butler.cancelScan(required()) }; break
      case 'classify': result = butler.classifications(required(), offset, limit); break
      case 'duplicates': result = await butler.duplicates(required(), int(values['min-size']), limit); break
      case 'search': result = butler.search(required(), { ...query, offset, limit }); break
      case 'plan': {
        const mode = values.mode
        if (mode !== undefined && mode !== 'category' && mode !== 'rename' && mode !== 'combined') {
          throw new ButlerError('SFB_INVALID_ARGUMENT', '无效的整理模式。')
        }
        const options: PlanOptions = {
          mode, filters: query, renameTemplate: values.template, relativeDirectory: values.target, extension: values.ext,
        }
        const { operations, ...summary } = await butler.createPlan(required(), options)
        result = { ...summary, total: operations.length, operations: operations.slice(offset, offset + (limit ?? 25)) }
        break
      }
      case 'show-plan': {
        const { operations, ...summary } = butler.plan(required())
        result = { ...summary, total: operations.length, operations: operations.slice(offset, offset + (limit ?? 25)) }
        break
      }
      case 'rules':
        if (operand) {
          const raw = readFileSync(operand, 'utf8')
          let rules: unknown
          try { rules = JSON.parse(raw) } catch { throw new ButlerError('SFB_INVALID_RULE', '规则 JSON 格式无效。') }
          butler.setRules(rules, values['expected-revision'])
        }
        result = butler.ruleSettings()
        break
      case 'backup': result = butler.backup(); break
      default: throw new ButlerError('SFB_INVALID_ARGUMENT', '未知命令。运行 --help 查看使用方式。')
    }
    console.log(JSON.stringify(result, null, 2))
  } finally {
    await butler.close()
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(JSON.stringify({ error: { code: errorCode(error), message } }))
  process.exitCode = 1
})
