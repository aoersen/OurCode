import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import Database from 'better-sqlite3'
import { SQLiteStore } from '../services/sqlite-store'

// better-sqlite3 ships a native binary built for the app's Electron runtime
// (Node ABI 123). Under a plain Node runner (system Node 24 / ABI 137)
// construction throws — skip the suite there instead of failing CI.
let sqliteUsable = true
try {
  new Database(':memory:').close()
} catch {
  sqliteUsable = false
}

describe.skipIf(!sqliteUsable)('SQLiteStore config group recovery', () => {
  let root: string
  let store: SQLiteStore

  function seed(id: string, name: string, apiKey: string): void {
    store.saveConfigGroup({
      id,
      name,
      baseUrl: 'https://api.example.com/v1',
      apiKey,
      systemPrompt: '',
      defaultModel: 'test-model',
      provider: 'openai',
      customHeaders: {},
    })
  }

  /** Open a second connection on the same DB (WAL allows it) to tamper with rows. */
  function withDb<T>(fn: (db: Database.Database) => T): T {
    const db = new Database(join(root, 'data', 'ourcode.db'))
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }

  function rawKey(id: string): Buffer {
    return withDb((db) => (db.prepare('SELECT api_key_encrypted FROM api_config_groups WHERE id = ?').get(id) as {
      api_key_encrypted: Buffer
    }).api_key_encrypted)
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'config-recovery-test-'))
    store = new SQLiteStore(root)
    seed('good', '正常配置', 'sk-good')
    seed('bad', '迁移来的配置', 'sk-old-machine')
    // Simulate a row whose ciphertext belongs to another machine / OS install:
    // physically valid blob, undecryptable with this machine's derived key.
    withDb((db) => {
      db.prepare('UPDATE api_config_groups SET api_key_encrypted = ? WHERE id = ?').run(
        Buffer.from('ciphertext-from-another-machine'),
        'bad',
      )
    })
  })

  afterEach(() => {
    store?.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('单把密钥解不开时不连坐其它配置', () => {
    const groups = store.getConfigGroups()

    expect(groups.map((g) => g.id).sort()).toEqual(['bad', 'good'])
    const bad = groups.find((g) => g.id === 'bad')!
    expect(bad.apiKey).toBe('')
    expect(bad.keyUnreadable).toBe(true)
    expect(bad.name).toBe('迁移来的配置')

    const good = groups.find((g) => g.id === 'good')!
    expect(good.apiKey).toBe('sk-good')
    expect(good.keyUnreadable).toBeUndefined()
  })

  it('只改名字/地址（空密钥）不会覆盖解不开的原密文', () => {
    const bad = store.getConfigGroups().find((g) => g.id === 'bad')!
    const before = rawKey('bad')

    const saved = store.saveConfigGroup({ ...bad, name: '改名后', apiKey: '' })

    expect(saved.name).toBe('改名后')
    expect(saved.keyUnreadable).toBe(true)
    expect(rawKey('bad').equals(before)).toBe(true)
  })

  it('填了新密钥后恢复可读并替换密文', () => {
    const bad = store.getConfigGroups().find((g) => g.id === 'bad')!
    const before = rawKey('bad')

    const saved = store.saveConfigGroup({ ...bad, apiKey: 'sk-new-machine' })

    expect(saved.keyUnreadable).toBeUndefined()
    expect(rawKey('bad').equals(before)).toBe(false)
    const reread = store.getConfigGroups().find((g) => g.id === 'bad')!
    expect(reread.apiKey).toBe('sk-new-machine')
    expect(reread.keyUnreadable).toBeUndefined()
  })

  it('坏掉的 custom_headers JSON 不影响整条配置', () => {
    withDb((db) => {
      db.prepare('UPDATE api_config_groups SET custom_headers = ? WHERE id = ?').run('{not-json', 'good')
    })

    const good = store.getConfigGroups().find((g) => g.id === 'good')!
    expect(good.customHeaders).toEqual({})
    expect(good.apiKey).toBe('sk-good')
  })
})
