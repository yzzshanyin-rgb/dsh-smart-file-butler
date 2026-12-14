import { randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Guard } from './guard.js'
import { ButlerError } from './types.js'

export const schemaVersion = 4
const dbName = 'butler.sqlite3'
const backupName = /^(daily|migration)-([0-9]{13})-[a-f0-9-]{36}\.sqlite3$/u
const restoredName = /^restored-[a-f0-9-]{36}$/u

export function privatePath(path: string, directory: boolean) {
  const stat = lstatSync(path)
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) {
    throw new ButlerError('SFB_STATE_UNSAFE', '状态目录及 SQLite 文件必须归当前用户所有且仅当前用户可访问。')
  }
  return stat
}

export function stateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  privatePath(path, true)
  return realpathSync(path)
}

function sync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export function stateDatabase(path: string) {
  const marker = join(path, 'active-database')
  try { privatePath(marker, false) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { file: join(path, dbName), restored: false }
    throw error
  }
  const name = readFileSync(marker, 'utf8')
  if (!restoredName.test(name)) throw new ButlerError('SFB_STATE_UNSAFE', '数据库恢复标识无效。')
  const dir = join(path, name)
  const file = join(dir, dbName)
  try {
    privatePath(dir, true)
    privatePath(file, false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ButlerError('SFB_STATE_CORRUPT', '已恢复的数据库文件缺失，请重新选择备份。')
    }
    throw error
  }
  return { file, restored: true }
}

function backupDirectory(path: string) {
  const dir = join(path, 'backups')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  privatePath(dir, true)
  return dir
}

function backupsIn(path: string) {
  const dir = join(path, 'backups')
  try { privatePath(dir, true) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return readdirSync(dir).flatMap((name) => {
    const match = backupName.exec(name)
    if (!match) return []
    try {
      const file = join(dir, name)
      return [{ name, kind: match[1], createdAt: Number(match[2]), bytes: privatePath(file, false).size, file }]
    } catch {
      return []
    }
  })
}

function newest<T extends { createdAt: number; name: string }>(items: T[]) {
  return items.sort((left, right) => right.createdAt - left.createdAt || right.name.localeCompare(left.name))
}

function allBackups(path: string) {
  const generations = readdirSync(path).filter((name) => restoredName.test(name)).map((name) => join(path, name))
  return newest([path, ...generations].flatMap((generation) => {
    privatePath(generation, true)
    return backupsIn(generation)
  }))
}

export function listBackups(path: string, acrossGenerations = true) {
  const items = acrossGenerations ? allBackups(path) : newest(backupsIn(path))
  return items.map(({ file: _file, ...item }) => item)
}

function verifyBackup(file: string) {
  privatePath(file, false)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      lstatSync(file + suffix)
      throw new Error('unexpected backup sidecar')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF;')
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
    if (version < 1 || version > schemaVersion || db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) throw new Error('integrity check failed')
    const names = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) => row.name))
    const expected = ['roots', 'scans', 'entries', 'rules', 'plans']
    if (version >= 2) expected.push('approvals', 'batches', 'operation_journal')
    if (version >= 3) expected.push('private_names')
    if (expected.some((name) => !names.has(name))) throw new Error('missing tables')
    if (version >= 4) {
      const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").all().map((row) => row.name)
      if (!['track_privacy','remove_privacy','update_privacy'].every((name) => triggers.includes(name))) {
        throw new Error('missing privacy tracking')
      }
      const required = {
        entries: ['file_id','name_lower','extension','category','size','modified_at','identity'],
        scans: ['generation','sealed','summary'], plans: ['scan_id','summary'], instance: ['uuid','privacy'],
        recovery: ['original_id','batch_id','state','version','plan_id','follow_id','follow_batch','updated_at','evidence'],
      }
      for (const [table, columns] of Object.entries(required)) {
        const actual = db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((row) => row.name)
        if (!names.has(table) || columns.some((column) => !actual.includes(column))) throw new Error('incomplete schema')
      }
      if (!db.prepare('SELECT uuid FROM instance WHERE id=1').get()?.uuid ||
          db.prepare('SELECT 1 FROM scans WHERE sealed=1 AND (generation IS NULL OR summary IS NULL) LIMIT 1').get() ||
          db.prepare('SELECT 1 FROM recovery r JOIN operation_journal j ON j.id=r.original_id WHERE j.batch_id!=r.batch_id LIMIT 1').get()) {
        throw new Error('inconsistent index')
      }
    }
    return version
  } finally {
    db.close()
  }
}

export function createBackup(db: DatabaseSync, path: string, kind: 'daily' | 'migration') {
  const dir = backupDirectory(path)
  const temp = mkdtempSync(join(dir, '.snapshot-'))
  const original = privatePath(temp, true)
  const snapshot = join(temp, dbName)
  const name = `${kind}-${Date.now()}-${randomUUID()}.sqlite3`
  try {
    db.prepare('VACUUM INTO ?').run(snapshot)
    chmodSync(snapshot, 0o600)
    verifyBackup(snapshot)
    sync(snapshot)
    renameSync(snapshot, join(dir, name))
    sync(dir)
    const older = listBackups(path, false).filter((item) => item.kind === kind && item.name !== name)
    for (const item of older.slice(kind === 'daily' ? 4 : 1)) unlinkSync(join(dir, item.name))
    return name
  } finally {
    try {
      privatePath(dir, true)
      const current = privatePath(temp, true)
      if (current.dev !== original.dev || current.ino !== original.ino) throw new Error('snapshot directory changed')
      for (const file of readdirSync(temp)) {
        if (![dbName, dbName + '-journal', dbName + '-wal', dbName + '-shm'].includes(file)) continue
        const item = join(temp, file)
        const info = lstatSync(item)
        if (info.isFile() && info.nlink === 1 && (!process.getuid || info.uid === process.getuid())) unlinkSync(item)
      }
      rmdirSync(temp)
    } catch {
      process.emitWarning('无法清理此次备份临时目录，请检查备份区。', { code: 'SFB_BACKUP_CLEANUP' })
    }
  }
}

export function restoreBackup(path: string, name: string) {
  if (!backupName.test(name)) throw new ButlerError('SFB_BACKUP_INVALID', '请选择文件管家生成的备份。')
  const guard = new Guard(path)
  const stateLock = guard.lock(join(path, 'state.lock'))
  if (stateLock === undefined) throw new ButlerError('SFB_BUSY', '请退出所有使用此数据库的文件管家实例后重试。', true)
  let operationLock: number | undefined
  try {
    operationLock = guard.lock(join(path, 'operation.lock'))
    if (operationLock === undefined) throw new ButlerError('SFB_BUSY', '整理操作仍在运行，请稍后重试。', true)
    const { file: backup } = verifiedBackup(path, name)
    const generation = `restored-${randomUUID()}`
    const dir = join(path, generation)
    mkdirSync(dir, { mode: 0o700 })
    const file = join(dir, dbName)
    copyFileSync(backup, file, constants.COPYFILE_EXCL)
    const version = verifyBackup(file)
    const db = new DatabaseSync(file)
    try {
      db.exec(`PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE;
        UPDATE roots SET data=json_set(data, '$.allowWrite', json('false'), '$.shareMetadata', json('false'),
          '$.aiPrivacy', 0, '$.needsReauthorization', json('true'));
        DELETE FROM plans;
        UPDATE scans SET data=json_set(data, '$.status', 'cancelled', '$.finishedAt', heartbeat), cancel_requested=1
          WHERE json_extract(data, '$.status') IN ('pending', 'running');`)
      if (version >= 2) db.exec('DELETE FROM approvals;')
      if (version >= 4) {
        db.prepare('UPDATE instance SET uuid=?').run(randomUUID())
        db.exec(`UPDATE recovery SET state='ready',plan_id=NULL,follow_id=NULL,version=version+1
          WHERE state='preview' AND follow_batch IS NULL AND NOT EXISTS(SELECT 1 FROM batches WHERE plan_id=recovery.plan_id)`)
      }
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    verifyBackup(file)
    sync(file)
    sync(dir)
    const marker = join(path, `.active-${randomUUID()}`)
    writeFileSync(marker, generation, { flag: 'wx', mode: 0o600 })
    sync(marker)
    renameSync(marker, join(path, 'active-database'))
    sync(path)
    return { restored: true }
  } finally {
    if (operationLock !== undefined) closeSync(operationLock)
    closeSync(stateLock)
  }
}

export function checkBackup(path: string, name: string) {
  return { valid: true, version: verifiedBackup(path, name).version }
}

function verifiedBackup(path: string, name: string) {
  if (!backupName.test(name)) throw new ButlerError('SFB_BACKUP_INVALID', '请选择文件管家生成的备份。')
  try {
    const item = allBackups(path).find((backup) => backup.name === name)
    if (!item) throw new Error('backup not found')
    const { file } = item
    return { file, version: verifyBackup(file) }
  } catch {
    throw new ButlerError('SFB_BACKUP_INVALID', '备份缺失、损坏或版本不兼容。请选择其他备份。')
  }
}

export function stateFailure(error: unknown) {
  if (error instanceof ButlerError && ['SFB_STATE_CORRUPT', 'SFB_STATE_VERSION', 'SFB_STATE_MIGRATION'].includes(error.code)) return error
  const code = (error as { errcode?: number })?.errcode ?? 0
  if ([5, 6].includes(code & 255)) return new ButlerError('SFB_BUSY', '数据库正在使用，请稍后重试。', true)
  if ([11, 26].includes(code & 255)) return new ButlerError('SFB_STATE_CORRUPT', 'SQLite 数据库已损坏，请选择备份恢复。')
}
