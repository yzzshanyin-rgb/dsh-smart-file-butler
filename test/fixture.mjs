import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const resolvedPath = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
