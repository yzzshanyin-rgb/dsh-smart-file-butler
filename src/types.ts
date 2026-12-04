export type Category = '文档' | '表格' | '演示文稿' | '图片' | '视频' | '音频' | '压缩包' | '安装包' | '代码' | '其他'

export interface Settings {
  enabled: boolean
  stateDir: string
  maxDepth: number
  maxFiles: number
  planTtlSeconds: number
}

export interface Root {
  id: string
  path: string
  identity: string
  maxDepth: number
  exclude: string[]
  shareMetadata: boolean
}

export interface Classification {
  category: Category
  mimeType: string
  method: 'signature' | 'extension' | 'unknown'
  confidence: number
  reason: string
}

export interface FileRecord {
  id: string
  relativePath: string
  kind: 'file' | 'directory'
  name: string
  extension: string
  size: number
  createdAt: number | null
  modifiedAt: number
  scannedAt: number
  identity: string
  fingerprint: string
  classification: Classification | null
  sha256?: string
}

export type ScanStatus = 'pending' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'

export interface Scan {
  id: string
  rootId: string
  status: ScanStatus
  startedAt: number
  finishedAt?: number
  files: number
  directories: number
  skipped: number
  failed: number
  warnings: Array<{ path: string; code: string }>
  limited: boolean
}

export interface Rule {
  id: string
  name: string
  enabled?: boolean
  priority: number
  when: {
    extensions?: string[]
    nameGlob?: string
    under?: string
    keywords?: string[]
    excludeKeywords?: string[]
    minSize?: number
    maxSize?: number
    modifiedAfter?: number
    modifiedBefore?: number
    mimeType?: string
    category?: Category
  }
  action: {
    directory?: string
    rename?: string
    category?: Category
    skip?: boolean
  }
}

export interface PlanOptions {
  mode?: 'category' | 'rename' | 'combined'
  renameTemplate?: string
  relativeDirectory?: string
  extension?: string
}

export interface Operation {
  id: string
  fileId: string
  source: string
  target: string | null
  type: 'MOVE' | 'RENAME' | 'SKIP'
  reason: string
  fingerprint: string
  confidence: number
  size: number
  conflict?: string
  selected: boolean
}

export interface Plan {
  id: string
  scanId: string
  rootId: string
  ruleVersion: string
  createdAt: number
  expiresAt: number
  operationCount: number
  totalBytes: number
  warnings: string[]
  operations: Operation[]
  digest: string
}

export class ButlerError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message)
  }
}

export function errorCode(error: unknown): string {
  if (error instanceof ButlerError) return error.code
  const nativeCode = (error as NodeJS.ErrnoException | undefined)?.code
  switch (nativeCode) {
    case 'EPERM': case 'EACCES': return 'SFB_PERMISSION_DENIED'
    case 'ELOOP': return 'SFB_SYMLINK_DENIED'
    case 'ENOENT': return 'SFB_SOURCE_NOT_FOUND'
    case 'EINVAL': case 'ENOTDIR': return 'SFB_FILE_CHANGED'
    default: return 'SFB_INTERNAL_ERROR'
  }
}
