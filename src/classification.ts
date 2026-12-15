import { extname, matchesGlob } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { ButlerError } from './types.js'
import type { Category, Classification, FileRecord, Rule } from './types.js'
import { parts } from './guard.js'

type Format = [Category, string]
const formats = new Map<string, Format>()
function extensions(category: Category, mime: string, values: string) {
  for (const value of values.split(' ')) formats.set(value, [category, mime])
}

extensions('文档', 'application/pdf', 'pdf')
extensions('文档', 'application/msword', 'doc')
extensions('文档', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx')
extensions('文档', 'text/plain', 'txt rtf')
extensions('文档', 'text/markdown', 'md markdown')
extensions('文档', 'message/rfc822', 'eml')
extensions('文档', 'text/calendar', 'ics')
extensions('文档', 'application/epub+zip', 'epub')
extensions('表格', 'application/vnd.ms-excel', 'xls')
extensions('表格', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx')
extensions('表格', 'text/csv', 'csv tsv')
extensions('演示文稿', 'application/vnd.ms-powerpoint', 'ppt')
extensions('演示文稿', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx')
extensions('演示文稿', 'application/x-iwork-keynote-sffkey', 'keynote')
extensions('图片', 'image/jpeg', 'jpg jpeg')
extensions('图片', 'image/png', 'png')
extensions('图片', 'image/gif', 'gif')
extensions('图片', 'image/tiff', 'tif tiff')
extensions('图片', 'image/webp', 'webp')
extensions('图片', 'image/heic', 'heic')
extensions('图片', 'image/heif', 'heif')
extensions('视频', 'video/mp4', 'mp4')
extensions('视频', 'video/quicktime', 'mov')
extensions('视频', 'video/x-matroska', 'mkv')
extensions('视频', 'video/x-msvideo', 'avi')
extensions('音频', 'audio/mpeg', 'mp3')
extensions('音频', 'audio/wav', 'wav')
extensions('音频', 'audio/flac', 'flac')
extensions('音频', 'audio/mp4', 'm4a')
extensions('压缩包', 'application/zip', 'zip')
extensions('压缩包', 'application/vnd.rar', 'rar')
extensions('压缩包', 'application/x-7z-compressed', '7z')
extensions('压缩包', 'application/x-tar', 'tar')
extensions('压缩包', 'application/gzip', 'gz tgz')
extensions('安装包', 'application/vnd.microsoft.portable-executable', 'exe')
extensions('安装包', 'application/x-msi', 'msi')
extensions('安装包', 'application/x-apple-diskimage', 'dmg')
extensions('安装包', 'application/octet-stream', 'pkg deb rpm')
extensions('代码', 'text/plain', 'js jsx ts tsx py java go rs rb php sh c h cpp css html json yaml yml toml')

const signatures: Array<[Buffer, Format]> = [
  [Buffer.from('%PDF-'), ['文档', 'application/pdf']],
  [Buffer.from('89504e470d0a1a0a', 'hex'), ['图片', 'image/png']],
  [Buffer.from('ffd8ff', 'hex'), ['图片', 'image/jpeg']],
  [Buffer.from('GIF87a'), ['图片', 'image/gif']],
  [Buffer.from('GIF89a'), ['图片', 'image/gif']],
  [Buffer.from('1f8b08', 'hex'), ['压缩包', 'application/gzip']],
  [Buffer.from('377abcaf271c', 'hex'), ['压缩包', 'application/x-7z-compressed']],
  [Buffer.from('526172211a0700', 'hex'), ['压缩包', 'application/vnd.rar']],
  [Buffer.from('fLaC'), ['音频', 'audio/flac']],
]
const zipSignatures = ['504b0304', '504b0506', '504b0708']
const zipContainers = new Set(['docx', 'xlsx', 'pptx', 'keynote', 'epub'])

export function classify(name: string, header: Buffer): Classification {
  const extension = extname(name).slice(1).toLowerCase()
  const signature = signatures.find(([prefix]) => header.subarray(0, prefix.length).equals(prefix))?.[1]
  const riff = header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii')
  const format: Format | undefined = signature ?? (
    zipSignatures.includes(header.subarray(0, 4).toString('hex')) && !zipContainers.has(extension)
      ? ['压缩包', 'application/zip']
      : riff === 'WEBP' ? ['图片', 'image/webp']
      : riff === 'WAVE' ? ['音频', 'audio/wav']
      : riff === 'AVI ' ? ['视频', 'video/x-msvideo']
      : undefined
  )
  if (format) return { category: format[0], mimeType: format[1], confidence: 0.95, method: 'signature', reason: '文件签名匹配' }

  const known = formats.get(extension)
  if (known) return { category: known[0], mimeType: known[1], confidence: 0.7, method: 'extension', reason: `扩展名 .${extension}` }
  return { category: '其他', mimeType: 'application/octet-stream', confidence: 0, method: 'unknown', reason: '未识别文件类型' }
}

const categories = Schema.union(['文档', '表格', '演示文稿', '图片', '视频', '音频', '压缩包', '安装包', '代码', '其他'] as const)
const ruleSchema = Schema.object({
  id: Schema.string().required(),
  name: Schema.string().required(),
  enabled: Schema.boolean(),
  priority: Schema.number().default(0),
  when: Schema.object({
    extensions: Schema.array(Schema.string()).max(100),
    nameGlob: Schema.string(),
    under: Schema.string(),
    keywords: Schema.array(Schema.string()).max(100),
    excludeKeywords: Schema.array(Schema.string()).max(100),
    minSize: Schema.natural(),
    maxSize: Schema.natural(),
    modifiedAfter: Schema.number(),
    modifiedBefore: Schema.number(),
    mimeType: Schema.string(),
    category: categories,
  }).required(),
  action: Schema.object({
    directory: Schema.string(),
    rename: Schema.string(),
    category: categories,
    skip: Schema.boolean(),
  }).required(),
})

export function validateRules(input: unknown): Rule[] {
  if (!Array.isArray(input) || input.length > 100) {
    throw new ButlerError('SFB_INVALID_RULE', '规则需要是最多 100 项的数组。')
  }
  const rules = input.map((item) => {
    try { return ruleSchema(item) } catch { throw new ButlerError('SFB_INVALID_RULE', '请检查规则字段和数据类型。') }
  })
  const ids = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || !rule.name.trim() || !Number.isSafeInteger(rule.priority) || ids.has(rule.id)) {
      throw new ButlerError('SFB_INVALID_RULE', '规则需要唯一 ID、名称和整数优先级。')
    }
    ids.add(rule.id)
    if ([rule.when.modifiedAfter, rule.when.modifiedBefore].some((v) => v !== undefined && !Number.isSafeInteger(v))) {
      throw new ButlerError('SFB_INVALID_RULE', '修改时间应为整数毫秒。')
    }
    try {
      if (rule.action.directory !== undefined) validateDirectoryTemplate(rule.action.directory)
      if (rule.when.under !== undefined) parts(rule.when.under)
      if (rule.action.rename !== undefined) validateTemplate(rule.action.rename)
    } catch (error) {
      if (error instanceof ButlerError) throw new ButlerError('SFB_INVALID_RULE', error.message)
      throw error
    }
    if (Object.values(rule.action).every((value) => value === undefined || value === false)) {
      throw new ButlerError('SFB_INVALID_RULE', '规则需要至少一个动作。')
    }
    if ((rule.when.minSize ?? 0) > (rule.when.maxSize ?? Infinity) ||
      (rule.when.modifiedAfter ?? -Infinity) > (rule.when.modifiedBefore ?? Infinity)) {
      throw new ButlerError('SFB_INVALID_RULE', '规则的范围起点必须小于或等于终点。')
    }
  }
  return rules.sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1))
}

export function matches(file: FileRecord, rule: Rule) {
  const when = rule.when
  const name = file.name.toLowerCase()
  return rule.enabled !== false &&
    (!when.extensions?.length || when.extensions.some((extension) => extension.replace(/^\./u, '').toLowerCase() === file.extension)) &&
    (!when.nameGlob || matchesGlob(file.name, when.nameGlob)) &&
    (!when.under || file.relativePath.startsWith(`${when.under}/`)) &&
    (!when.keywords?.length || when.keywords.some((value) => name.includes(value.toLowerCase()))) &&
    (!when.excludeKeywords?.some((value) => name.includes(value.toLowerCase()))) &&
    file.size >= (when.minSize ?? 0) && file.size <= (when.maxSize ?? Infinity) &&
    file.modifiedAt >= (when.modifiedAfter ?? -Infinity) && file.modifiedAt <= (when.modifiedBefore ?? Infinity) &&
    (!when.mimeType || when.mimeType === file.classification?.mimeType) &&
    (!when.category || when.category === file.classification?.category)
}

export function validateTemplate(template: string) {
  if (!template || template.length > 255 || /[/\\\0]/u.test(template) ||
      /[{}]/u.test(template.replace(/\{(?:name|ext|date|year|month|category|seq|title)\}/gu, ''))) {
    throw new ButlerError('SFB_INVALID_TEMPLATE', '重命名模板包含非法路径或不支持的变量。')
  }
}

function dateValue(file: FileRecord, source: 'modified' | 'capture' | 'document') {
  if (source === 'capture') return file.captureDate
  if (source === 'document') return file.documentDate
  const parsed = new Date(file.modifiedAt)
  const iso = Number.isFinite(parsed.getTime()) ? parsed.toISOString() : ''
  return /^\d{4}-\d{2}-\d{2}T/u.test(iso) ? iso.slice(0, 10) : undefined
}

function checkDate(template: string, date: string | undefined, source: 'modified' | 'capture' | 'document') {
  if (/\{(?:date|year|month)\}/u.test(template) &&
      (!date || (date.length < 10 && /\{(?:date|month)\}/u.test(template)))) {
    if (source === 'modified') throw new ButlerError('SFB_MODIFIED_DATE_UNAVAILABLE', '修改日期无效或超出四位年份范围。')
    throw new ButlerError(source === 'capture' ? 'SFB_CAPTURE_DATE_UNAVAILABLE' : 'SFB_DOCUMENT_DATE_UNAVAILABLE',
      source === 'capture' ? '未找到拍摄日期，已保留原位置。' : '文档没有可确定的日期，已保留原位置。')
  }
}

export function validateDirectoryTemplate(template: string) {
  parts(template, true)
  if (/[{}]/u.test(template.replace(/\{(?:category|year|month|date)\}/gu, ''))) {
    throw new ButlerError('SFB_INVALID_TEMPLATE', '目标目录模板仅支持分类、年份、月份和日期。')
  }
}

export function directoryFor(template: string, file: FileRecord, category: Category, source: 'modified' | 'capture' | 'document' = 'modified') {
  const date = dateValue(file, source)
  checkDate(template, date, source)
  const fields: Record<string, string | undefined> = { category, date, year: date?.slice(0, 4), month: date?.slice(5, 7) }
  const output = template.replace(/\{([a-z]+)\}/gu, (_, key: string) => fields[key] ?? '')
  parts(output, true)
  return output
}

export function documentDate(title: string | undefined) {
  if (!title) return
  const years = new Set([...title.matchAll(/(?<!\d)(?:19|20)\d{2}(?!\d)/gu)].map((match) => match[0]))
  if (years.size !== 1) return
  const exact = new Set([...title.matchAll(/(?<!\d)((?:19|20)\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日|(?!\d))/gu)].map((match) =>
    `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`).filter((text) => {
      const parsed = new Date(text + 'T00:00:00Z')
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text
    }))
  if (exact.size > 1) return
  return exact.size === 1 ? [...exact][0] : [...years][0]
}

export function rename(file: FileRecord, template: string, category: Category, index: number, dateSource: 'modified' | 'capture' | 'document' = 'modified', suffix = '', budget = 255) {
  const extension = extname(file.name)
  const date = dateValue(file, dateSource)
  checkDate(template, date, dateSource)
  const variables: Record<string, string> = {
    name: extension ? file.name.slice(0, -extension.length) : file.name,
    ext: extension.slice(1), date: date ?? '', year: date?.slice(0, 4) ?? '', month: date?.slice(5, 7) ?? '',
    category, seq: String(index).padStart(3, '0'), title: file.title ?? '',
  }
  if (template.includes('{title}') && !file.title) {
    throw new ButlerError('SFB_TITLE_UNAVAILABLE', '文档标题未提取，已保留原名称。')
  }
  const render = () => {
    let name = template.replace(/\{([a-z]+)\}/gu, (_, key: string) => variables[key] ?? '')
    name = name.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, '_').replace(/[. ]+$/u, '')
    if (!name) return ''
    if (!template.includes('{ext}') && extension && !name.toLowerCase().endsWith(extension.toLowerCase())) name += extension
    const ext = extname(name)
    return name.slice(0, name.length - ext.length) + suffix + ext
  }
  let result = render()
  if (!result) throw new ButlerError('SFB_INVALID_TEMPLATE', '重命名结果为空。')
  const fits = () => result.length > 0 && Buffer.byteLength(result.normalize('NFD')) <= budget
  if (!fits() && template.includes('{title}')) {
    const segments = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(variables.title!)]
    while (!fits() && segments.length > 1) {
      segments.pop()
      variables.title = segments.map(({ segment }) => segment).join('')
      result = render()
      if (!result) break
    }
  }
  if (!fits()) throw new ButlerError('SFB_INVALID_TARGET', '名称超过安全字节上限，请缩短固定文本。')
  parts(result, true)
  return result
}

const documentTags: Array<[RegExp, string]> = [
  [/合同|协议|agreement|contract/iu, '合同'],
  [/发票|invoice/iu, '发票'],
  [/报告|report/iu, '报告'],
  [/简历|résumé|resume/iu, '简历'],
]

export function contentClassification(file: FileRecord): Classification | null {
  const current = file.classification
  if (!current || !file.title) return current
  const hint = documentTags.find(([pattern]) => pattern.test(file.title!))
  if (!hint || current.category !== '文档') return current
  return {
    ...current, subcategory: hint[1], method: 'content', confidence: Math.max(0.8, current.confidence),
    reason: `文档标题匹配「${hint[1]}」`,
  }
}
