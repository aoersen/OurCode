/**
 * Dedicated SQLite worker for the chat history hot path.
 *
 * Opening a long conversation used to block the Electron main process while
 * better-sqlite3 read every row and JSON-parsed `tool_calls` / `tool_results`
 * (multi-MB for a 1000+ message session). Saving was the mirror image: the
 * whole session was serialized into SQLite on the same event loop that serves
 * every window/IPC message.
 *
 * This worker owns a second connection (WAL, same DB file) and handles only
 * session messages + session writes. The main process keeps its own connection
 * for metadata, config, checkpoints and usage — table-disjoint except the
 * session row, so writes are serialized by SQLite's busy handler.
 *
 * Requests are processed in FIFO order on this thread, which also guarantees
 * "save then delete" / "save then read" ordering for a session without any
 * extra locking in the main process.
 */
import { parentPort, workerData } from 'worker_threads'
import { SQLiteStore } from './sqlite-store'

const { userDataPath } = workerData as { userDataPath?: string }

const port = parentPort
if (!port) {
  throw new Error('sqlite-worker must be started as a worker thread')
}

let store: SQLiteStore | null = null

function getStore(): SQLiteStore {
  if (!store) {
    if (!userDataPath) throw new Error('sqlite-worker: userDataPath missing')
    // Schema setup/migrations already ran on the main connection before this
    // worker was spawned. A second migration pass would race the ALTERs.
    store = new SQLiteStore(userDataPath, { skipMigrations: true, busyTimeoutMs: 5000 })
  }
  return store
}

interface WorkerRequest {
  id: number
  method: string
  args: unknown[]
}

port.on('message', (request: WorkerRequest) => {
  const { id, method, args } = request
  try {
    const db = getStore()
    let result: unknown
    switch (method) {
      case 'ping':
        result = true
        break
      case 'getSessionMessages':
        result = db.getSessionMessages(String(args[0] ?? ''))
        break
      case 'saveSession':
        result = db.saveSession(args[0] as Parameters<SQLiteStore['saveSession']>[0])
        break
      case 'saveSessionMeta':
        result = db.saveSessionMeta(args[0] as Parameters<SQLiteStore['saveSessionMeta']>[0])
        break
      case 'updateSessionMode':
        db.updateSessionMode(String(args[0] ?? ''), args[1] as 'main' | 'office' | 'claw')
        result = true
        break
      case 'deleteSession':
        db.deleteSession(String(args[0] ?? ''))
        result = true
        break
      case 'close':
        db.close()
        store = null
        result = true
        break
      default:
        throw new Error(`sqlite-worker: unknown method "${method}"`)
    }
    port.postMessage({ id, ok: true, result })
  } catch (error) {
    port.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? `${error.message}` : String(error),
    })
  }
})
