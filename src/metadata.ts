import { inflateRawSync } from 'node:zlib'

export interface Metadata {
  title?: string
  captureDate?: string
  excerpt?: string
}

export interface Reader {
  size: number
  read(offset: number, length: number): Buffer
}

const LIMIT = 128 * 1024
const tidy = (value: string | undefined, length = 180) =>
  value?.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, length) || undefined

function decodeXml(text: string) {
  return text.replace(/&(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[a-f\d]{1,6});/giu, (entity) => {
    const known: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" }
    if (known[entity]) return known[entity]
    const hexadecimal = entity.startsWith('&#x')
    const code = parseInt(entity.slice(hexadecimal ? 3 : 2, -1), hexadecimal ? 16 : 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ''
  })
}

function docxPart(reader: Reader, name: string) {
  const tailSize = Math.min(reader.size, 65_557)
  const tail = reader.read(reader.size - tailSize, tailSize)
  let end = tail.length - 22
  while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 ||
    end + 22 + tail.readUInt16LE(end + 20) !== tail.length)) end--
  if (end < 0 || tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6)) return
  const length = tail.readUInt32LE(end + 12)
  const offset = tail.readUInt32LE(end + 16)
  if (length > 1024 * 1024 || offset + length > reader.size) return
  const directory = reader.read(offset, length)
  for (let i = 0; i + 46 <= directory.length;) {
    if (directory.readUInt32LE(i) !== 0x02014b50) return
    const nameLength = directory.readUInt16LE(i + 28)
    const next = i + 46 + nameLength + directory.readUInt16LE(i + 30) + directory.readUInt16LE(i + 32)
    if (next > directory.length) return
    if (directory.toString('utf8', i + 46, i + 46 + nameLength) === name) {
      const flags = directory.readUInt16LE(i + 8)
      const method = directory.readUInt16LE(i + 10)
      const compressed = directory.readUInt32LE(i + 20)
      const decoded = directory.readUInt32LE(i + 24)
      const position = directory.readUInt32LE(i + 42)
      if (flags & 1 || decoded > LIMIT || compressed > LIMIT) return
      const local = reader.read(position, 30)
      if (local.length !== 30 || local.readUInt32LE(0) !== 0x04034b50) return
      const payload = reader.read(position + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), compressed)
      if (payload.length !== compressed || (method !== 0 && method !== 8)) return
      const result = method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: LIMIT })
      if (result.length !== decoded) return
      return result.toString('utf8')
    }
    i = next
  }
}

function pdfString(value: string) {
  if (value.startsWith('<')) {
    const hex = value.slice(1, -1).replace(/\s/gu, '')
    const content = Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex')
    if (content[0] === 0xfe && content[1] === 0xff && content.length % 2 === 0) {
      return content.subarray(2).swap16().toString('utf16le')
    }
    return content.toString('latin1')
  }
  return value.slice(1, -1).replace(/\\([0-7]{1,3}|.)/gu, (_, escape: string) => {
    if (/^[0-7]/u.test(escape)) return String.fromCharCode(parseInt(escape, 8))
    return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' } as Record<string, string>)[escape] ?? escape
  })
}

function exifCalendar(text: string) {
  const fields = /^(\d{4}):(\d{2}):(\d{2}) \d{2}:\d{2}:\d{2}/u.exec(text)
  if (!fields) return
  const date = `${fields[1]}-${fields[2]}-${fields[3]}`
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return date
}

function tiffCaptureDate(buffer: Buffer) {
  if (buffer.length < 8) return
  const endian = buffer.toString('ascii', 0, 2)
  if (endian !== 'II' && endian !== 'MM') return
  const little = endian === 'II'
  const read16 = (at: number) => little ? buffer.readUInt16LE(at) : buffer.readUInt16BE(at)
  const read32 = (at: number) => little ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at)
  if (read16(2) !== 42) return
  const entry = (offset: number, tag: number) => {
    if (offset + 2 > buffer.length) return
    const count = read16(offset)
    for (let i = 0; i < count; i++) {
      const index = offset + 2 + i * 12
      if (index + 12 > buffer.length) return
      if (read16(index) === tag) return index
    }
  }
  const exif = entry(read32(4), 0x8769)
  if (exif === undefined || read16(exif + 2) !== 4 || read32(exif + 4) !== 1) return
  const original = entry(read32(exif + 8), 0x9003)
  if (original === undefined || read16(original + 2) !== 2) return
  const length = read32(original + 4), offset = read32(original + 8)
  if (length >= 19 && offset + length <= buffer.length) {
    return exifCalendar(buffer.toString('ascii', offset, offset + Math.min(length, 32)))
  }
}

function imageCaptureDate(buffer: Buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    for (let at = 2; at + 4 <= buffer.length && buffer[at] === 0xff;) {
      const marker = buffer[at + 1]
      if (marker === 0xda || marker === 0xd9) break
      const length = buffer.readUInt16BE(at + 2)
      if (length < 2 || at + 2 + length > buffer.length) break
      if (marker === 0xe1 && buffer.toString('latin1', at + 4, at + 10) === 'Exif\0\0') {
        const result = tiffCaptureDate(buffer.subarray(at + 10, at + 2 + length))
        if (result) return result
      }
      at += length + 2
    }
  }
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    for (let at = 8; at + 12 <= buffer.length;) {
      const end = at + 12 + buffer.readUInt32BE(at)
      if (end > buffer.length) break
      if (buffer.toString('ascii', at + 4, at + 8) === 'eXIf') return tiffCaptureDate(buffer.subarray(at + 8, end - 4))
      at = end
    }
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    for (let at = 12; at + 8 <= buffer.length;) {
      const length = buffer.readUInt32LE(at + 4)
      if (at + 8 + length > buffer.length) break
      if (buffer.toString('ascii', at, at + 4) === 'EXIF') {
        const offset = buffer.toString('latin1', at + 8, at + 14) === 'Exif\0\0' ? 14 : 8
        return tiffCaptureDate(buffer.subarray(at + offset, at + 8 + length))
      }
      at += 8 + length + (length % 2)
    }
  }
}

export function readMetadata(extension: string, reader: Reader, excerpt = false): Metadata {
  if (['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff'].includes(extension)) {
    const prefix = reader.read(0, LIMIT)
    return { captureDate: ['tif', 'tiff'].includes(extension) ? tiffCaptureDate(prefix) : imageCaptureDate(prefix) }
  }
  if (['md', 'markdown', 'txt'].includes(extension)) {
    const prefix = reader.read(0, 16_384).toString('utf8').replace(/^\uFEFF/u, '')
    const heading = /^#{1,6}\s+(.+?)\s*#*$/mu.exec(prefix)?.[1]
    const firstLine = prefix.split(/\r?\n/u).find((line) => line.trim())
    return { title: tidy(heading ?? firstLine), excerpt: excerpt ? tidy(prefix, 800) : undefined }
  }
  if (extension === 'docx') {
    try {
      const properties = docxPart(reader, 'docProps/core.xml')
      const title = /<dc:title(?:\s[^>]*)?>([^<]{1,4096})<\/dc:title>/iu.exec(properties ?? '')?.[1]
      const document = excerpt ? docxPart(reader, 'word/document.xml') : undefined
      const sample = document ? [...document.matchAll(/<w:t(?:\s[^>]*)?>([^<]{1,4000})<\/w:t>/gu)]
        .slice(0, 50).map((match) => decodeXml(match[1]!)).join(' ') : undefined
      const result = { title: title ? tidy(decodeXml(title)) : undefined, excerpt: tidy(sample, 800) }
      return result.title || result.excerpt ? result : {}
    } catch {
      return {}
    }
  }
  if (extension === 'pdf') {
    const start = reader.read(0, LIMIT).toString('latin1')
    if (!start.startsWith('%PDF-')) return {}
    const end = reader.size > LIMIT ? reader.read(Math.max(LIMIT, reader.size - LIMIT), LIMIT).toString('latin1') : ''
    const text = end + '\n' + start
    const title = /\/Title\s*(<([\da-f\s]{2,2048})>|\((?:\\.|[^\\()]){1,1024}\))/iu.exec(text)?.[1]
    return { title: title ? tidy(pdfString(title)) : undefined }
  }
  return {}
}
