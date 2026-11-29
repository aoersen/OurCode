/**
 * Main-process client for the chat SQLite worker.
 *
 * Every call is a promise; the worker processes requests FIFO, so a save
 * followed by delete/read observes the write. If the worker cannot start or
 * dies (native module failure, OOM), calls reject and the IPC handlers fall
 * back to the synchronous store — chat history keeps working, just on the main
 * thread again.
 */
import { Worker } from 'worker_threads'
import { join } from 'path'
import type { ChatMessage, ChatSession } from '../../shared/types'

type SavePayload = Parameters<import('./sqlite-store').SQLiteStore['saveSession']>[0]

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export class ChatDbWorker {
  private worker: Worker | null = null
  private seq = 0
  private pending = new Map<number, PendingCall>()
  private inflight = new Set<Promise<unknown>>()
  private disposed = false

  constructor(private readonly userDataPath: string) {}

  /** Spawn + open the DB ahead of the first conversation switch. */
  warmup(): void {
    try {
      void this.call('ping').catch(() => { /* fallback path handles it */ })
    } catch {
      /* worker unavailable — synchronous fallback still works */
    }
  }

  getSessionMessages(sessionId: string): Promise<ChatMessage[]> {
    return this.call<ChatMessage[]>('getSessionMessages', sessionId)
  }

  saveSession(session: SavePayload): Promise<ChatSession> {
    return this.call<ChatSession>('saveSession', session)
  }

  saveSessionMeta(session: SavePayload): Promise<ChatSession> {
    return this.call<ChatSession>('saveSessionMeta', session)
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.call<void>('deleteSession', sessionId)
  }

  updateSessionMode(sessionId: string, mode: 'main' | 'office' | 'claw'): Promise<void> {
    return this.call<void>('updateSessionMode', sessionId, mode)
  }

  /** Resolve once every request already queued has finished (used before a
   *  destructive full reset that runs on the main connection). */
  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight])
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.failAll(new Error('chat db worker disposed'))
    const worker = this.worker
    this.worker = null
    if (!worker) return
    // Best-effort: ask the worker to close its connection, then terminate.
    try {
      worker.postMessage({ id: -1, method: 'close', args: [] })
    } catch { /* already dead */ }
    const timer = setTimeout(() => { void worker.terminate() }, 500)
    worker.once('exit', () => clearTimeout(timer))
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('chat db worker disposed'))
    const worker = this.ensureWorker()
    const id = ++this.seq
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      try {
        worker.postMessage({ id, method, args })
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    const tracked = promise as Promise<unknown>
    this.inflight.add(tracked)
    const done = () => { this.inflight.delete(tracked) }
    tracked.then(done, done)
    return promise
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker
    const workerPath = join(__dirname, 'sqlite-worker.js')
    const worker = new Worker(workerPath, {
      workerData: { userDataPath: this.userDataPath },
    })
    worker.on('message', (message: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const call = this.pending.get(message.id)
      if (!call) return
      this.pending.delete(message.id)
      if (message.ok) call.resolve(message.result)
      else call.reject(new Error(message.error || 'sqlite worker error'))
    })
    worker.on('error', (error) => {
      this.failAll(error)
      this.worker = null
    })
    worker.on('exit', (code) => {
      if (code !== 0) this.failAll(new Error(`sqlite worker exited with code ${code}`))
      if (this.worker === worker) this.worker = null
    })
    this.worker = worker
    return worker
  }

  private failAll(error: Error): void {
    for (const call of this.pending.values()) call.reject(error)
    this.pending.clear()
  }
}
