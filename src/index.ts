import type { Context } from '@deepseek-ai/cordis'
import { Butler } from './butler.js'
import { settings } from './config.js'
import { toolsFor } from './tools.js'
import type { Settings } from './types.js'

export { Config } from './config.js'
export const name = 'dsh-smart-file-butler'
export const inject = ['tools']

export function apply(ctx: Context, options: Settings) {
  const config = settings(options)
  if (!config.enabled) return

  const butler = new Butler(config)
  ctx.effect(() => {
    const unregister: Array<() => void> = []
    try {
      for (const tool of toolsFor(butler)) unregister.push(ctx.tools.register(tool))
    } catch (error) {
      for (const dispose of unregister.reverse()) dispose()
      void butler.close()
      throw error
    }
    return () => {
      for (const dispose of unregister.reverse()) dispose()
      void butler.close()
    }
  })
}
