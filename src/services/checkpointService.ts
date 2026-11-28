/**
 * Checkpoint capture — snapshots the file(s) a write tool is about to touch so
 * the user can revert. Shared by the main agent loop and subagents so every
 * AI-initiated file mutation is revertable (Windsurf-style checkpoints).
 */
import { v4 as uuidv4 } from 'uuid'
import type { Checkpoint } from '@/types'
import { writeToolPaths } from './tools/writePaths'

/** A missing file is a normal "didn't exist yet". Any OTHER read failure means
 *  the pre-image is unknown — recording it as "did not exist" would make a
 *  revert DELETE an existing file. */
function isMissingFile(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  return e?.code === 'ENOENT' || /ENOENT|no such file or directory/i.test(String(e?.message ?? error))
}

/** A pre-image above this size is not worth persisting: it is most likely
 *  binary/build output, JSON-escaping it inflates the row, and the synchronous
 *  INSERT blocks the main process for the duration. The file is still marked
 *  snapshotFailed so a revert never mistakes it for "did not exist". */
export const MAX_CHECKPOINT_FILE_BYTES = 5 * 1024 * 1024

/** Whole-batch ceiling across all files of one write tool. Without it a single
 *  call touching many large files can still produce a multi-hundred-MB row. */
export const MAX_CHECKPOINT_TOTAL_BYTES = 16 * 1024 * 1024

/** UTF-8 byte length without Node's Buffer — the renderer is sandboxed. */
function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).byteLength
}

export async function captureCheckpoint(
  sessionId: string,
  tc: { name: string; arguments?: Record<string, any> },
  messageId?: string,
): Promise<Checkpoint | null> {
  // Deduped so a file edited twice is captured once, letting the whole batch be
  // reverted in one go.
  const targets = writeToolPaths(tc.name, tc.arguments)
  if (targets.length === 0) return null

  const files: Array<{ path: string; content: string; existed: boolean; snapshotFailed?: boolean }> = []
  let totalBytes = 0
  if (tc.name !== 'create_directory') {
    for (const target of targets) {
      // Check the size before reading: readFile decodes the WHOLE file and the
      // main process is blocked while it does. A binary APK/exe pre-image used
      // to land in this table (one row was 25 MB), bloating the DB and freezing
      // the window on every save. `stat` is not available in some test stubs —
      // fall back to the read path there.
      if (typeof window.electronAPI.stat === 'function') {
        try {
          const st = await window.electronAPI.stat(target)
          if (st && !st.isFile) {
            files.push({ path: target, content: '', existed: true, snapshotFailed: true })
            continue
          }
          if (st && (st.size > MAX_CHECKPOINT_FILE_BYTES || totalBytes + st.size > MAX_CHECKPOINT_TOTAL_BYTES)) {
            files.push({ path: target, content: '', existed: true, snapshotFailed: true })
            continue
          }
        } catch (error) {
          if (isMissingFile(error)) {
            files.push({ path: target, content: '', existed: false })
            continue
          }
          // Locked / permission: fall through to readFile, which records the
          // precise failure as snapshotFailed below.
        }
      }
      try {
        const { content } = await window.electronAPI.readFile(target)
        const bytes = utf8ByteLength(content)
        if (bytes > MAX_CHECKPOINT_FILE_BYTES || totalBytes + bytes > MAX_CHECKPOINT_TOTAL_BYTES) {
          // The file grew between stat and read (or stat was unavailable).
          files.push({ path: target, content: '', existed: true, snapshotFailed: true })
          continue
        }
        totalBytes += bytes
        files.push({ path: target, content, existed: true })
      } catch (error) {
        if (isMissingFile(error)) {
          // File doesn't exist yet (write_file creating a new file).
          files.push({ path: target, content: '', existed: false })
        } else {
          // Exists but unreadable (locked / permission / I/O). Keep the entry
          // so the write is not blocked, but mark it so revert skips it.
          files.push({ path: target, content: '', existed: false, snapshotFailed: true })
        }
      }
    }
  }

  if (files.length === 0) return null

  const label = targets.length === 1
    ? `${tc.name} → ${targets[0].split(/[/\\]/).pop() || targets[0]}`
    : `${tc.name} → ${targets.length} 个文件`

  const checkpoint: Checkpoint = {
    id: uuidv4(),
    sessionId,
    createdAt: Date.now(),
    label,
    messageId: messageId || undefined,
    files,
  }

  await window.electronAPI.checkpointCreate(checkpoint)

  // The renderer only needs paths/metadata: pre-image contents live in the
  // main process and are fetched per file when a diff is opened. Keeping them
  // in the chat store made every checkpoint-list refresh copy whole file
  // contents into renderer memory.
  return {
    ...checkpoint,
    files: files.map((f) => ({
      path: f.path,
      content: '',
      existed: f.existed,
      ...(f.snapshotFailed ? { snapshotFailed: true } : {}),
    })),
  }
}
