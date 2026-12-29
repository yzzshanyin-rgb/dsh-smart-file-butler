export type Category = '文档' | '表格' | '演示文稿' | '图片' | '视频' | '音频' | '压缩包' | '安装包' | '代码' | '其他'

export interface Settings {
  enabled: boolean
  stateDir: string
  maxDepth: number
  maxFiles: number
  planTtlSeconds: number
  historyRetentionDays: number
  uiEnabled: boolean
  enableAI: boolean
  aiEndpoint: string
  aiModel: string
  logLevel: LogLevel
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type Log = (level: LogLevel, event: string, details: object) => void
export type PrivacyLevel = 0 | 1 | 2 | 3

export interface Root {
  id: string
  path: string
  identity: string
  caseSensitive?: boolean
  maxDepth: number
  exclude: string[]
  shareMetadata: boolean
  aiPrivacy?: PrivacyLevel
  needsReauthorization?: boolean
  allowWrite?: boolean
  revision?: string
}

export interface Classification {
  category: Category
  mimeType: string
  method: 'signature' | 'extension' | 'unknown' | 'content' | 'ai'
  confidence: number
  reason: string
  subcategory?: string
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
  title?: string
  captureDate?: string
  documentDate?: string
}

export type ScanStatus = 'pending' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'

export interface Scan {
  generation?: string
  invalidated?: boolean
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
  warningOverflow?: { visibility: string; visible: number }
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
  scope?: import('./scope.js').Scope
  filters?: import('./scope.js').Filters
  confirmPartial?: boolean
  mode?: 'category' | 'rename' | 'combined'
  classificationMode?: 'rules' | 'content'
  dateSource?: 'modified' | 'capture' | 'document'
  category?: Category
  subcategory?: string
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
  parents?: { source: string[]; target: string[] }
  retryOfOperationId?: string
  retryVersion?: number
  reversesId?: string
  contentDerived?: boolean
  privateDirectory?: string
  quarantineGroupId?: string
}

export interface QuarantineKeep {
  groupId: string
  fileId: string
  source: string
  identity: string
  fingerprint: string
  memberIds: string[]
}

export interface Plan {
  scope?: import('./scope.js').Scope
  options?: PlanOptions
  rootRevision?: string
  retryBatchId?: string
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
  undoBatchId?: string
  duplicateQuarantine?: true
  quarantineKeeps?: QuarantineKeep[]
}


export type OperationState = 'pending' | 'prepared' | 'succeeded' | 'failed' | 'skipped' | 'needs_recovery' | 'undone'
export type BatchState = 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'

export interface JournalEntry {
  operation: Operation
  state: OperationState
  startedAt?: number
  finishedAt?: number
  committedFingerprint?: string
  code?: string
  undoneAt?: number
}

export interface Batch {
  id: string
  planId: string
  planDigest: string
  scanId: string
  rootId: string
  rootPath: string
  ruleVersion: string
  kind: 'organize' | 'undo'
  reversesBatchId?: string
  startedAt: number
  finishedAt?: number
  status: BatchState
  interrupted?: boolean
  lastReconciledAt?: number
  rootRevision?: string
  selectedCount?: number
  listedCount?: number
  unselectedCount?: number
  blockedCount?: number
  operationCount: number
  successCount: number
  failedCount: number
  skippedCount: number
  recoveryCount: number
}

export interface Approval {
  tokenHash: string
  rootRevision?: string
  planId: string
  planDigest: string
  ownerId: string
  rootId: string
  createdAt: number
  expiresAt: number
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
    case 'EEXIST': return 'SFB_TARGET_EXISTS'
    case 'EXDEV': return 'SFB_CROSS_VOLUME_UNSUPPORTED'
    case 'EINVAL': case 'ENOTDIR': return 'SFB_FILE_CHANGED'
    default: return 'SFB_INTERNAL_ERROR'
  }
}
