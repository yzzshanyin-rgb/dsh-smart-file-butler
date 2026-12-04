import type { Context } from '@deepseek-ai/cordis'
import { Butler } from './butler.js'
import { settings } from './config.js'
import { registerWeb } from './web.js'
import { toolsFor } from './tools.js'
import type { LogLevel, Settings } from './types.js'

export { Config } from './config.js'
export const name = 'dsh-smart-file-butler'
export const inject = ['tools']

export function apply(ctx: Context, options: Settings) {
  const config = settings(options)
  if (!config.enabled) return

  const levels: LogLevel[] = ['debug', 'info', 'warn', 'error']
  const threshold = levels.indexOf(config.logLevel)
  const butler = new Butler(config, (level, event, details) => {
    if (levels.indexOf(level) >= threshold) console[level]('[smart-file-butler]', event, JSON.stringify(details))
  })
  registerWeb(ctx, butler)
  ctx.effect(() => {
    const unregister: Array<() => void> = []
    try {
      for (const tool of toolsFor(butler)) unregister.push(ctx.tools.register(tool))
    } catch (error) {
      for (const dispose of unregister.reverse()) dispose()
      void butler.close()
      throw error
    }
    return async () => {
      for (const dispose of unregister.reverse()) dispose()
      await butler.close()
    }
  })
}
