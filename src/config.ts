import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import type { Settings } from './types.js'
import { suggestionEndpoint } from './ai.js'
import { ButlerError } from './types.js'

export const defaultStateDir = () => process.env.SFB_STATE_DIR || join(homedir(), '.dsh-smart-file-butler')

export const Config: Schema<Settings> = Schema.object({
  enabled: Schema.boolean().default(true),
  stateDir: Schema.string().default(''),
  maxDepth: Schema.natural().max(64).default(6),
  maxFiles: Schema.natural().min(1).max(100_000).default(100_000),
  planTtlSeconds: Schema.natural().min(1).max(86_400).default(600),
  historyRetentionDays: Schema.natural().min(1).max(3650).default(180),
  uiEnabled: Schema.boolean().default(true),
  enableAI: Schema.boolean().default(false),
  aiEndpoint: Schema.string().default(''),
  aiModel: Schema.string().default(''),
  logLevel: Schema.union(['debug', 'info', 'warn', 'error'] as const).default('info'),

})

export function settings(input: Partial<Settings> = {}): Settings {
  let config: Settings
  try { config = Config(input as Settings) } catch {
    throw new ButlerError('SFB_INVALID_CONFIG', '配置项的类型或取值范围无效。')
  }
  config.stateDir ||= defaultStateDir()
  if (!isAbsolute(config.stateDir)) {
    throw new ButlerError('SFB_INVALID_CONFIG', '状态目录须使用绝对路径。')
  }
  if (config.enableAI) {
    suggestionEndpoint(config.aiEndpoint)
    if (!config.aiModel.trim()) throw new ButlerError('SFB_INVALID_CONFIG', '请设置 AI 模型名称。')
  }
  return config
}
