import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  captureCheckpoint,
  MAX_CHECKPOINT_FILE_BYTES,
} from '@/services/checkpointService'

const readFileStub = vi.fn()
const statStub = vi.fn()
const createStub = vi.fn()

beforeEach(() => {
  readFileStub.mockReset()
  statStub.mockReset()
  createStub.mockReset()
  createStub.mockResolvedValue({ ok: true })
  vi.stubGlobal('window', {
    electronAPI: {
      readFile: (p: string) => readFileStub(p),
      stat: (p: string) => statStub(p),
      checkpointCreate: (cp: unknown) => createStub(cp),
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('captureCheckpoint read-failure semantics', () => {
  it('stores the pre-image in the DB but returns a content-less copy', async () => {
    readFileStub.mockResolvedValue({ content: 'old', encoding: 'utf-8', hasBom: false })
    statStub.mockResolvedValue({ size: 3, isFile: true })
    const cp = await captureCheckpoint('s1', { name: 'edit_file', arguments: { path: 'E:/p/a.ts' } })

    // The main process keeps the content (revert needs it)…
    expect(createStub).toHaveBeenCalledTimes(1)
    expect(createStub.mock.calls[0][0].files).toEqual([
      { path: 'E:/p/a.ts', content: 'old', existed: true },
    ])
    // …while the renderer only receives metadata (contents are fetched lazily
    // for the diff view, so they must not sit in the chat store).
    expect(cp?.files).toEqual([{ path: 'E:/p/a.ts', content: '', existed: true }])
  })

  it('treats ENOENT as a genuinely new file (revert should delete it)', async () => {
    statStub.mockRejectedValue(new Error("Error: ENOENT: no such file or directory, open 'E:/p/new.ts'"))
    const cp = await captureCheckpoint('s1', { name: 'write_file', arguments: { path: 'E:/p/new.ts' } })
    expect(cp?.files[0]).toEqual({ path: 'E:/p/new.ts', content: '', existed: false })
    expect(cp?.files[0].snapshotFailed).toBeUndefined()
    expect(readFileStub).not.toHaveBeenCalled()
  })

  it('marks an unreadable existing file instead of recording a destructive "absent"', async () => {
    statStub.mockRejectedValue(new Error('EPERM: not permitted'))
    readFileStub.mockRejectedValue(new Error('EBUSY: resource busy or locked'))
    const cp = await captureCheckpoint('s1', { name: 'edit_file', arguments: { path: 'E:/p/locked.ts' } })
    expect(cp?.files[0].path).toBe('E:/p/locked.ts')
    expect(cp?.files[0].existed).toBe(false)
    expect(cp?.files[0].snapshotFailed).toBe(true)
  })

  it('skips the read and marks the file when it is too large', async () => {
    statStub.mockResolvedValue({ size: MAX_CHECKPOINT_FILE_BYTES + 1, isFile: true })
    const cp = await captureCheckpoint('s1', { name: 'edit_file', arguments: { path: 'E:/p/big.apk' } })
    expect(readFileStub).not.toHaveBeenCalled()
    expect(cp?.files[0]).toEqual({ path: 'E:/p/big.apk', content: '', existed: true, snapshotFailed: true })
  })

  it('skips directories', async () => {
    statStub.mockResolvedValue({ size: 0, isFile: false })
    const cp = await captureCheckpoint('s1', { name: 'write_file', arguments: { path: 'E:/p/dir' } })
    expect(readFileStub).not.toHaveBeenCalled()
    expect(cp?.files[0]).toMatchObject({ path: 'E:/p/dir', existed: true, snapshotFailed: true })
  })

  it('stops storing once the per-checkpoint byte budget is exhausted', async () => {
    // Each file fits individually (< 5 MB); together they exceed the batch cap.
    const perFile = 4 * 1024 * 1024 + 1
    statStub.mockResolvedValue({ size: perFile, isFile: true })
    readFileStub.mockResolvedValue({
      content: 'x'.repeat(perFile),
      encoding: 'utf-8',
      hasBom: false,
    })
    const cp = await captureCheckpoint('s1', {
      name: 'multi_edit_file',
      arguments: {
        edits: [
          { path: 'E:/p/a.ts', oldText: 'a', newText: 'b' },
          { path: 'E:/p/b.ts', oldText: 'a', newText: 'b' },
          { path: 'E:/p/c.ts', oldText: 'a', newText: 'b' },
          { path: 'E:/p/d.ts', oldText: 'a', newText: 'b' },
        ],
      },
    })
    expect(cp?.files).toHaveLength(4)
    expect(cp?.files.slice(0, 3).every((f) => !f.snapshotFailed)).toBe(true)
    expect(readFileStub).toHaveBeenCalledTimes(3)
    expect(cp?.files[3]).toMatchObject({ path: 'E:/p/d.ts', snapshotFailed: true })
  })

  it('skips create_directory (no file pre-image)', async () => {
    const cp = await captureCheckpoint('s1', { name: 'create_directory', arguments: { path: 'E:/p/new-dir' } })
    expect(cp).toBeNull()
  })
})
