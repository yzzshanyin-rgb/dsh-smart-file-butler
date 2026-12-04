import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const platform = process.platform
if (platform !== 'darwin' && platform !== 'linux') {
  console.log('此平台暂不提供文件系统适配器。')
  process.exit(0)
}

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const headers = dirname(require.resolve('node-api-headers/package.json'))
const output = join(root, 'dist', 'native')
mkdirSync(output, { recursive: true })
const linker = platform === 'darwin' ? ['-bundle', '-undefined', 'dynamic_lookup'] : ['-shared']
const result = spawnSync(process.env.CC || 'cc', [
  '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-fPIC', ...linker,
  '-I', join(headers, 'include'), join(root, 'native', 'path.c'),
  '-o', join(output, `path-${platform}-${process.arch}.node`),
], { stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
