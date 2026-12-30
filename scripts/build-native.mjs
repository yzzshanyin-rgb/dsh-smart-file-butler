import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
cpSync(join(root, 'ui'), join(root, 'dist', 'ui'), { recursive: true })
const cliPath = join(root, 'dist', 'cli.js')
if (existsSync(cliPath)) chmodSync(cliPath, 0o755)
const platform = process.platform
if (platform !== 'darwin' && platform !== 'linux') {
  console.log('此平台暂不提供原生文件系统适配器。')
  process.exit(0)
}

const require = createRequire(import.meta.url)
const headers = dirname(require.resolve('node-api-headers/package.json'))
const output = join(root, 'dist', 'native')
mkdirSync(output, { recursive: true })
const deployment = platform === 'darwin' ? ['-mmacosx-version-min=14.0'] : []
const linker = platform === 'darwin' ? ['-bundle', '-undefined', 'dynamic_lookup'] : ['-shared']
const result = spawnSync(process.env.CC || 'cc', [
  '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-fPIC', ...deployment, ...linker,
  '-I', join(headers, 'include'), join(root, 'native', 'path.c'),
  '-o', join(output, `path-${platform}-${process.arch}.node`),
], { stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)

if (platform === 'darwin') {
  const helperPath = join(output, `move-${platform}-${process.arch}`)
  const helper = spawnSync(process.env.CC || 'cc', [
    '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', ...deployment,
    join(root, 'native', 'move-darwin.c'), '-framework', 'CoreFoundation', '-o', helperPath,
  ], { stdio: 'inherit' })
  if (helper.error) throw helper.error
  if (helper.status === 0 && existsSync(helperPath)) chmodSync(helperPath, 0o755)
  process.exitCode = helper.status ?? 1
}
