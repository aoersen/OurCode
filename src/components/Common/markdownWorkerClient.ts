/**
 * Renderer-side client for the markdown parse worker.
 *
 * The worker chunk (marked + highlight.js) is only fetched when the first very
 * large message is rendered — normal messages keep the synchronous path and
 * pay no worker startup. A failed worker call rejects so the caller can fall
 * back to a synchronous parse.
 */
import MarkdownWorker from '@/workers/markdown.worker?worker'

interface PendingRender {
  resolve: (html: string) => void
  reject: (error: Error) => void
}

let worker: Worker | null = null
let seq = 0
const pending = new Map<number, PendingRender>()

function ensureWorker(): Worker {
  if (worker) return worker
  const created = new MarkdownWorker()
  created.onmessage = (event: MessageEvent<{ id: number; ok: boolean; html?: string; error?: string }>) => {
    const call = pending.get(event.data.id)
    if (!call) return
    pending.delete(event.data.id)
    if (event.data.ok && typeof event.data.html === 'string') call.resolve(event.data.html)
    else call.reject(new Error(event.data.error || 'markdown worker error'))
  }
  created.onerror = (event) => {
    const error = new Error(event.message || 'markdown worker crashed')
    for (const call of pending.values()) call.reject(error)
    pending.clear()
    // Drop the broken worker; the next call starts a fresh one (or falls back).
    worker = null
  }
  worker = created
  return created
}

/** Parse markdown to raw HTML in the worker. Caller must sanitize. */
export function renderMarkdownInWorker(content: string, copyLabel: string): Promise<string> {
  const target = ensureWorker()
  const id = ++seq
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    try {
      target.postMessage({ id, content, copyLabel })
    } catch (error) {
      pending.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
