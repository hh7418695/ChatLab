import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, it } from 'node:test'

import { ZipArchiveReader } from './archive-reader'
import { WhatsAppZipResolver } from './whatsapp-zip-resolver'
import { writeZipFixture } from './test-utils'

const CHAT_TEXT = [
  '[2026/7/9 23:39:03] Messages and calls are end-to-end encrypted.',
  '[2026/7/9 02:28:09] Alice: Hey',
  '[2026/7/9 02:28:37] Bob: Hi',
].join('\n')

describe('WhatsAppZipResolver', () => {
  it('detects, scans, and materializes a WhatsApp chat TXT archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chatlab-whatsapp-zip-'))
    try {
      const zipPath = join(dir, 'whatsapp.zip')
      writeZipFixture(zipPath, [{ name: '_chat.txt', content: CHAT_TEXT }])

      const reader = new ZipArchiveReader(zipPath)
      const resolver = new WhatsAppZipResolver()
      assert.equal(resolver.detect(await reader.listEntries()), true)

      const chats = await resolver.scan(reader)
      assert.equal(chats.length, 1)
      assert.equal(chats[0].chatId, '_chat.txt')
      assert.equal(chats[0].name, 'Alice')
      assert.equal(chats[0].messageCount, 3)
      assert.equal(chats[0].memberCount, 2)

      const materialized = await resolver.materialize(reader, chats[0], join(dir, 'materialized'))
      assert.equal(materialized.formatId, 'whatsapp-native-txt')
      assert.equal(existsSync(materialized.manifestPath), true)
      assert.equal(readFileSync(materialized.manifestPath, 'utf8'), CHAT_TEXT)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses the WhatsApp file name when deriving the chat name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chatlab-whatsapp-zip-name-'))
    try {
      const zipPath = join(dir, 'whatsapp.zip')
      writeZipFixture(zipPath, [{ name: '与开心每一天的 WhatsApp 聊天.txt', content: CHAT_TEXT }])

      const resolver = new WhatsAppZipResolver()
      const chats = await resolver.scan(new ZipArchiveReader(zipPath))
      assert.equal(chats[0].name, '开心每一天')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
