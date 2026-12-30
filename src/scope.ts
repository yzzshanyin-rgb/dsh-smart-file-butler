import { createHash } from 'node:crypto'
import { parts } from './guard.js'
import { ButlerError } from './types.js'
import type { FileRecord, Root, Scan, Rule } from './types.js'

export const SEARCH_SORTS = ['path_asc', 'size_desc', 'size_asc', 'mtime_desc', 'mtime_asc'] as const
export type SearchSort = typeof SEARCH_SORTS[number]

export interface Filters {
  name?: string
  extension?: string
  category?: string
  directory?: string
  minSize?: number
  maxSize?: number
  modifiedAfter?: number
  modifiedBefore?: number
}
export interface Scope {
  kind: 'all' | 'filtered'
  filters: Filters
  count: number
  scopeDigest: string
  channel: 'local' | 'model'
}

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, canonical(v)])) : value
export const rulesRevision = (rules: Rule[]) => digest(canonical(rules))
export const ruleActionDigest = (action: Rule['action']) => digest({
  category: action.category,
  directory: action.directory,
  rename: action.rename,
  skip: action.skip ? true : undefined,
})

export function filters(input: Filters): Filters {
  const out: Filters = {}
  for (const key of ['name', 'extension', 'category', 'directory'] as const) {
    const value = input[key]
    if (value === undefined || value === '') continue
    if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) throw new ButlerError('SFB_INVALID_ARGUMENT', '筛选条件无效。')
    if (key === 'directory') parts(value)
    const text = key === 'name' ? value.toLowerCase() : key === 'extension' ? value.replace(/^\./u, '').toLowerCase() : value
    if (text) out[key] = text
  }
  for (const key of ['minSize', 'maxSize', 'modifiedAfter', 'modifiedBefore'] as const) {
    const value = input[key]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || (key.endsWith('Size') && value < 0)) {
      throw new ButlerError('SFB_INVALID_ARGUMENT', '大小和修改时间应为整数。')
    }
    out[key] = value
  }
  if ((out.minSize ?? 0) > (out.maxSize ?? Infinity) || (out.modifiedAfter ?? -Infinity) > (out.modifiedBefore ?? Infinity)) {
    throw new ButlerError('SFB_INVALID_ARGUMENT', '筛选范围的起点应不晚于终点。')
  }
  return out
}

export function matchesFilter(file: FileRecord, f: Filters) {
  return (!f.name || file.name.toLowerCase().includes(f.name)) &&
    (!f.extension || file.extension === f.extension) && (!f.category || file.classification?.category === f.category) &&
    (!f.directory || file.relativePath.startsWith(f.directory + '/')) &&
    file.size >= (f.minSize ?? 0) && file.size <= (f.maxSize ?? Infinity) &&
    file.modifiedAt >= (f.modifiedAfter ?? -Infinity) && file.modifiedAt <= (f.modifiedBefore ?? Infinity)
}

export function makeScope(root: Root, scan: Scan, model: boolean, version: string, query: Filters, count: number): Scope {
  if (!scan.generation) throw changed()
  const channel = model ? 'model' : 'local'
  const normalized = filters(query)
  const kind = Object.keys(normalized).length ? 'filtered' : 'all'
  return { kind, channel, filters: normalized, count,
    scopeDigest: digest([1, root.id, root.revision, scan.id, scan.generation, channel, version, kind, normalized, count]) }
}

export const changed = () => new ButlerError('SFB_SCOPE_CHANGED', '扫描范围或可见性已变化，请重新查找并核对。')
