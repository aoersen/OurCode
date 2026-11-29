import { useEffect, useMemo, useRef, useState } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
// Light code-block syntax (极简纯净版): chat code blocks are now light panels
// in light mode; the dark theme restores github-dark colors via the
// `:root.dark .code-block .hljs-*` rules in global.css.
import 'highlight.js/styles/github.css'
import { t, getLocale } from '@/i18n'
import { escapeHtml, renderMarkdownToHtml, renderMarkdownToHtmlWithImageRewriter } from './markdownCore'
import { renderMarkdownInWorker } from './markdownWorkerClient'

/**
 * Very large committed messages run marked + highlight.js in a worker: the
 * synchronous pass blocks the UI thread for hundreds of ms (a single 100 KB
 * code-heavy answer), while a short skeleton is imperceptible. Smaller
 * messages keep the synchronous path — no worker startup, no async flash.
 */
const MARKDOWN_WORKER_MIN_CHARS = 48_000

interface MarkdownRendererProps {
  content: string
  /** Optional: resolve a relative image href into an absolute URL before
   *  rendering. The file preview uses this to point local images at the
   *  ourcode-file:// protocol. Chat passes nothing (no file context). */
  rewriteImageSrc?: (href: string) => string
}

// DOMPurify's default URI allowlist (http/https/ftp/mailto/...) drops custom
// schemes. `ourcode-file:` is the app's own local-file protocol (only serves
// files under the user's opened roots), so markdown file previews can reference
// local images through it. Chat never produces such URLs — the extra entry is a
// no-op there.
const ALLOWED_URI_REGEXP = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|ourcode-file):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i

/**
 * Parsed-HTML cache for committed messages. `marked + hljs + DOMPurify` is the
 * dominant cost when a long conversation is re-mounted (session switch, editor
 * detach, window resize remount); the same message content parses to the same
 * HTML, so keep the last N results. Only used when no per-call image rewriter
 * is supplied (that callback makes the output context-dependent); the key
 * includes the locale because the code-block Copy label is localized.
 */
const markdownHtmlCache = new Map<string, string>()
const MARKDOWN_CACHE_LIMIT = 200
const MARKDOWN_CACHE_MAX_CONTENT = 200_000

function cachedMarkdownHtml(content: string, locale: string): string | null {
  const key = `${locale}\u0000${content}`
  const hit = markdownHtmlCache.get(key)
  if (hit === undefined) return null
  // LRU touch — re-insert so the most recently used entry is evicted last.
  markdownHtmlCache.delete(key)
  markdownHtmlCache.set(key, hit)
  return hit
}

function cacheMarkdownHtml(content: string, locale: string, html: string): void {
  if (content.length > MARKDOWN_CACHE_MAX_CONTENT) return
  const key = `${locale}\u0000${content}`
  markdownHtmlCache.set(key, html)
  while (markdownHtmlCache.size > MARKDOWN_CACHE_LIMIT) {
    const oldest = markdownHtmlCache.keys().next().value
    if (oldest === undefined) break
    markdownHtmlCache.delete(oldest)
  }
}

function sanitizeMarkdownHtml(html: string): string {
  // Sanitize before injecting: marked no longer sanitizes and AI/tool output is
  // untrusted. `<mark>`, `<kbd>` and `<details>` are allowed as rich typography;
  // nothing executable slips through (no onclick/onerror/script).
  return DOMPurify.sanitize(html, {
    ADD_TAGS: ['mark', 'kbd', 'details', 'summary'],
    ADD_ATTR: ['open'],
    ALLOWED_URI_REGEXP,
  })
}

export default function MarkdownRenderer({ content, rewriteImageSrc }: MarkdownRendererProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const locale = getLocale()
  const copyLabel = t('common.copy')
  const cacheable = !rewriteImageSrc
  const cacheKey = `${locale}\u0000${content}`
  const cached = cacheable ? cachedMarkdownHtml(content, locale) : null
  const needsWorker = cacheable && cached === null && content.length >= MARKDOWN_WORKER_MIN_CHARS
  /** Worker result for a very large message (keyed so a content change can't
   *  show a stale render). */
  const [asyncResult, setAsyncResult] = useState<{ key: string; html: string } | null>(null)

  const html = useMemo(() => {
    if (cached !== null) return cached
    if (!needsWorker) {
      try {
        const parsed = rewriteImageSrc
          ? renderMarkdownToHtmlWithImageRewriter(content, copyLabel, rewriteImageSrc)
          : renderMarkdownToHtml(content, copyLabel)
        const safe = sanitizeMarkdownHtml(parsed)
        if (cacheable) cacheMarkdownHtml(content, locale, safe)
        return safe
      } catch {
        return DOMPurify.sanitize(`<p>${escapeHtml(content)}</p>`)
      }
    }
    if (asyncResult?.key === cacheKey) return asyncResult.html
    // Very large message still parsing off-thread — the skeleton branch below
    // renders instead of blocking the UI thread.
    return null
    // Re-render the code-block Copy label when the language changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, rewriteImageSrc, getLocale(), copyLabel, cacheable, cacheKey, cached, needsWorker, asyncResult])

  useEffect(() => {
    if (!needsWorker || asyncResult?.key === cacheKey) return
    let cancelled = false
    renderMarkdownInWorker(content, copyLabel)
      .then((raw) => {
        if (cancelled) return
        const safe = sanitizeMarkdownHtml(raw)
        cacheMarkdownHtml(content, locale, safe)
        setAsyncResult({ key: cacheKey, html: safe })
      })
      .catch(() => {
        if (cancelled) return
        // Worker unavailable (CSP / crash): parse synchronously as a fallback so
        // the message still renders, just with the old main-thread cost.
        try {
          const safe = sanitizeMarkdownHtml(renderMarkdownToHtml(content, copyLabel))
          cacheMarkdownHtml(content, locale, safe)
          setAsyncResult({ key: cacheKey, html: safe })
        } catch {
          setAsyncResult({ key: cacheKey, html: DOMPurify.sanitize(`<p>${escapeHtml(content)}</p>`) })
        }
      })
    return () => { cancelled = true }
  }, [needsWorker, asyncResult?.key, cacheKey, content, copyLabel, locale])

  // Event-delegated copy button (works under CSP, no inline handlers)
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const handleClick = (e: MouseEvent) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>('.copy-btn')
      if (!btn) return
      const codeEl = btn.closest('.code-block')?.querySelector('code')
      if (codeEl) {
        navigator.clipboard.writeText(codeEl.textContent || '').catch(() => { /* ignore */ })
      }
    }

    container.addEventListener('click', handleClick)
    return () => container.removeEventListener('click', handleClick)
  }, [])

  return html !== null ? (
    <div
      ref={containerRef}
      className="markdown-body text-sm leading-relaxed"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : (
    // Keep the SAME element/ref as the rendered branch: the copy-button
    // delegation effect runs once on mount, so swapping in a different element
    // would leave the listener attached to a detached node.
    <div ref={containerRef} className="markdown-body text-sm leading-relaxed" aria-busy="true">
      <div className="h-3 w-2/3 rounded bg-nova-hover animate-pulse mb-2" />
      <div className="h-3 w-full rounded bg-nova-hover animate-pulse mb-2" />
      <div className="h-3 w-5/6 rounded bg-nova-hover animate-pulse" />
    </div>
  )
}

/** 流式 markdown 的尾随节流渲染。Agent 循环每 50ms 冲刷一次 store（见
 *  chatStore 的 STREAM_FLUSH_MS），而 marked + highlight.js + DOMPurify 对
 *  整段渐增回答的同步解析依然是每次冲刷最重的开销（O(n²) 总量）。这里把
 *  解析频率进一步限制到 STREAM_MARKDOWN_THROTTLE_MS —— 文本刷新约 8fps，
 *  对聊天肉眼无感，但大幅降低主线程阻塞；尾随定时器保证结束后必然收敛到
 *  最终 content（不会丢尾巴）。 */
const STREAM_MARKDOWN_THROTTLE_MS = 120

/** 流式阶段的轻量渲染器：marked + DOMPurify，但不做代码块语法高亮、也不
 *  透传模型输出的原始 HTML（后者改为转义成文本，而不是只依赖 DOMPurify）。
 *  流式期间每 ~120ms 都要重解析整段渐增回答，`hljs.highlight`（对不断变长的
 *  代码块整块重高亮）是其中最重的一项；去掉后单次解析从几十~上百 ms 降到个
 *  位数 ms。该轮 commit 后由已提交消息的完整 MarkdownRenderer 接管渲染，
 *  语法高亮会在消息落定那一刻一次性出现 —— 这里永远只是预览。 */
const streamRenderer = new marked.Renderer()
streamRenderer.code = function (...args: any[]) {
  const first = args[0]
  const text = typeof first === 'object' ? first.text : first
  const lang = typeof first === 'object' ? first.lang : args[1]
  const language = lang || 'plaintext'
  return `<div class="code-block"><div class="code-header"><span class="code-lang">${escapeHtml(language)}</span></div><pre><code class="hljs language-${escapeHtml(language)}">${escapeHtml(text)}</code></pre></div>`
}
streamRenderer.html = function (...args: any[]) {
  // Raw HTML in a live stream must render as TEXT — escaping here (instead of
  // relying on DOMPurify alone) keeps the light path safe by construction.
  const first = args[0]
  const raw = typeof first === 'object' ? first.text : first
  return escapeHtml(raw)
}

export function StreamingMarkdown({ content }: { content: string }) {
  const [display, setDisplay] = useState(content)
  const lastRenderAtRef = useRef(0)

  useEffect(() => {
    if (content === display) return
    const wait = Math.max(0, STREAM_MARKDOWN_THROTTLE_MS - (Date.now() - lastRenderAtRef.current))
    const id = setTimeout(() => {
      lastRenderAtRef.current = Date.now()
      setDisplay(content)
    }, wait)
    return () => clearTimeout(id)
    // Only react to new content — `display` is intentionally read from the
    // closure (the value at the time content last changed), so the timer always
    // targets the newest chunk and converges when the stream ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content])

  const html = useMemo(() => {
    try {
      const parsed = marked.parse(display, { renderer: streamRenderer })
      return DOMPurify.sanitize(parsed as string, {
        ADD_TAGS: ['mark', 'kbd', 'details', 'summary'],
        ADD_ATTR: ['open'],
        ALLOWED_URI_REGEXP,
      })
    } catch {
      // Never block the stream on a parse failure — show the raw text escaped
      return escapeHtml(display).replace(/\n/g, '<br>')
    }
  }, [display])

  return (
    <div
      className="markdown-body text-sm leading-relaxed"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
