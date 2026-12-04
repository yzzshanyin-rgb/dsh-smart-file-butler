import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import type { Settings } from './types.js'
import { ButlerError } from './types.js'

export const defaultStateDir = () => process.env.SFB_STATE_DIR || join(homedir(), '.dsh-smart-file-butler')

export const Config: Schema<Settings> = Schema.object({
  enabled: Schema.boolean().default(true),
  stateDir: Schema.string().default(''),
  maxDepth: Schema.natural().max(64).default(6),
  maxFiles: Schema.natural().min(1).max(100_000).default(100_000),
  planTtlSeconds: Schema.natural().min(1).max(86_400).default(600),
})

export function settings(input: Partial<Settings> = {}): Settings {
  const config = Config(input as Settings)
  config.stateDir ||= defaultStateDir()
  if (!isAbsolute(config.stateDir)) {
    throw new ButlerError('SFB_INVALID_CONFIG', '状态目录须使用绝对路径。')
  }
  return config
}
