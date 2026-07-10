import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ArchiveImportError } from './errors'
import type { ZipArchiveReader } from './archive-reader'
import type { ArchiveEntrySummary, ArchiveResolver, MaterializedImport, PreparedImportChat } from './types'

const TXT_FILE = /\.txt$/i
const GOOGLE_TAKEOUT_ROOT = /^Takeout\/Google Chat\//
const MAX_SCAN_BYTES = 512 * 1024
const MAX_NAME_BYTES = 240

const WHATSAPP_FILENAME_PATTERNS = [
  /^_chat\.txt$/i,
  /WhatsApp/i,
  /^与.+的\s*WhatsApp\s*聊天\.txt$/i,
  /^與.+的\s*WhatsApp\s*對話\.txt$/i,
]

const WHATSAPP_CONTENT_PATTERNS = [
  /消息和通话已进行端到端加密/,
  /訊息與通話已受端對端加密保護/,
  /Messages and calls are end-to-end encrypted/i,
  /你发送给自己的消息已进行端到端加密/,
]

const MESSAGE_HEADER_PATTERNS = [
  /^\d{1,4}\/\d{1,2}\/\d{1,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:[\s\u2009\u202F]*(?:AM|PM|A\.M\.|P\.M\.|上午|下午|午前|午後|오전|오후))?\s+-\s+.+/i,
  /^\[\d{1,4}\/\d{1,2}\/\d{1,4}[\s,].*\d{1,2}:\d{2}(?::\d{2})?.*\]\s+.+/i,
]

function isTxtFile(entry: ArchiveEntrySummary): boolean {
  return !entry.isDirectory && TXT_FILE.test(entry.name)
}

function baseName(entryName: string): string {
  return path.posix.basename(entryName)
}

function isLikelyWhatsAppName(entryName: string): boolean {
  const name = baseName(entryName)
  return WHATSAPP_FILENAME_PATTERNS.some((pattern) => pattern.test(name))
}

function cleanLine(line: string): string {
  return line
    .replace(/^(?:\uFEFF|\u200E|\u200F|\u200B|\u200C|\u200D|\u2060)+/, '')
    .replace(/(?:\u200E|\u200F|\u200B|\u200C|\u200D|\u2060)/g, '')
    .trim()
}

async function readPrefix(stream: Readable, maxBytes = MAX_SCAN_BYTES): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const remaining = maxBytes - total
    if (remaining <= 0) break
    chunks.push(buffer.subarray(0, remaining))
    total += Math.min(buffer.length, remaining)
    if (total >= maxBytes) break
  }
  return Buffer.concat(chunks).toString('utf8')
}

function inspectPrefix(content: string): {
  isWhatsApp: boolean
  messageCount: number
  memberCount: number
  memberNames: string[]
} {
  const members = new Set<string>()
  let messageCount = 0
  let hasWhatsAppSignal = WHATSAPP_CONTENT_PATTERNS.some((pattern) => pattern.test(content))

  for (const rawLine of content.split(/\r?\n/)) {
    const line = cleanLine(rawLine)
    if (!line) continue
    if (!MESSAGE_HEADER_PATTERNS.some((pattern) => pattern.test(line))) continue

    messageCount++
    hasWhatsAppSignal = true
    const bracketContent = line.match(/^\[[^\]]+\]\s+(.+)$/)?.[1]
    const dashContent = line.match(
      /^\d{1,4}\/\d{1,2}\/\d{1,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:[\s\u2009\u202F]*(?:AM|PM|A\.M\.|P\.M\.|上午|下午|午前|午後|오전|오후))?\s+-\s+(.+)$/i
    )?.[1]
    const body = bracketContent ?? dashContent ?? ''
    const sender = body.match(/^(.+?):\s*.+$/)?.[1]?.trim()
    if (sender) members.add(sender)
  }

  return { isWhatsApp: hasWhatsAppSignal, messageCount, memberCount: members.size, memberNames: Array.from(members) }
}

function isPlaceholderChatName(name: string): boolean {
  return /^_?chat$/i.test(name) || /^whatsapp(?:[-_\s].*)?$/i.test(name)
}

function inferPrivateChatName(memberNames: string[], fallbackName: string): string {
  if (!isPlaceholderChatName(fallbackName)) return fallbackName
  if (memberNames.length === 0) return fallbackName
  const nonSelfMember = memberNames.find((name) => !/^me$|^i$|^myself$|^我$|^自己$|^本人$/i.test(name.trim()))
  return nonSelfMember || memberNames[0]
}

function deriveChatName(entryName: string, memberNames: string[] = []): string {
  const filename = baseName(entryName)
  const zhCn = filename.match(/^与(.+?)的\s*WhatsApp\s*聊天\.txt$/i)
  if (zhCn) return zhCn[1].trim()
  const zhTw = filename.match(/^與(.+?)的\s*WhatsApp\s*對話\.txt$/i)
  if (zhTw) return zhTw[1].trim()

  if (/^_chat\.txt$/i.test(filename)) {
    const parent = path.posix.basename(path.posix.dirname(entryName))
    if (parent && parent !== '.' && parent !== '/') return inferPrivateChatName(memberNames, parent)
    return inferPrivateChatName(memberNames, 'WhatsApp Chat')
  }

  return inferPrivateChatName(memberNames, filename.replace(/\.txt$/i, '').trim() || 'WhatsApp Chat')
}

function safeTargetName(entryName: string): string {
  const raw = baseName(entryName).replace(/\.txt$/i, '') || 'chat'
  const sanitized = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'chat'
  return `${sanitized.slice(0, MAX_NAME_BYTES)}.txt`
}

export class WhatsAppZipResolver implements ArchiveResolver {
  readonly id = 'whatsapp-zip'
  readonly platform = 'whatsapp'

  detect(entries: ArchiveEntrySummary[]): boolean {
    if (entries.some((entry) => GOOGLE_TAKEOUT_ROOT.test(entry.name))) return false

    const txtEntries = entries.filter(isTxtFile)
    if (txtEntries.length === 0) return false
    return txtEntries.some((entry) => isLikelyWhatsAppName(entry.name)) || txtEntries.length === 1
  }

  async scan(reader: ZipArchiveReader): Promise<PreparedImportChat[]> {
    const chats: PreparedImportChat[] = []
    const entries = await reader.listEntries()
    const txtEntries = entries.filter(isTxtFile)
    const singleTxtEntryName = txtEntries.length === 1 ? txtEntries[0].name : null

    await reader.visitEntries(async (entry, openStream) => {
      if (!isTxtFile(entry)) return
      if (!isLikelyWhatsAppName(entry.name) && entry.name !== singleTxtEntryName) return

      const prefix = await readPrefix(await openStream())
      const inspection = inspectPrefix(prefix)
      if (!inspection.isWhatsApp) return

      chats.push({
        chatId: entry.name,
        name: deriveChatName(entry.name, inspection.memberNames),
        type: inspection.memberCount > 2 ? 'group' : 'private',
        messageCount: inspection.messageCount,
        memberCount: inspection.memberCount,
      })
    })

    if (chats.length === 0) {
      throw new ArchiveImportError('error.archive_unsupported', 'WhatsApp chat TXT file was not found in archive')
    }

    return chats.sort((a, b) => a.chatId.localeCompare(b.chatId))
  }

  async materialize(
    reader: ZipArchiveReader,
    chat: PreparedImportChat,
    targetDir: string
  ): Promise<MaterializedImport> {
    let found = false
    const targetPath = path.join(targetDir, safeTargetName(chat.chatId))
    fs.mkdirSync(targetDir, { recursive: true })

    await reader.visitEntries(async (entry, openStream) => {
      if (entry.name !== chat.chatId || entry.isDirectory) return
      found = true
      await pipeline(await openStream(), fs.createWriteStream(targetPath, { flags: 'wx' }))
    })

    if (!found) {
      throw new ArchiveImportError('error.archive_corrupt', `WhatsApp chat file was not found: ${chat.chatId}`)
    }

    return { manifestPath: targetPath, formatId: 'whatsapp-native-txt' }
  }
}
