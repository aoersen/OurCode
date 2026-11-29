/**
 * Markdown parse worker — runs marked + highlight.js off the UI thread for
 * very large committed messages. Returns UNSANITIZED HTML; the renderer must
 * run DOMPurify before injecting it into the DOM.
 */
import { renderMarkdownToHtml } from '@/components/Common/markdownCore'

interface RenderRequest {
  id: number
  content: string
  copyLabel: string
}

self.onmessage = (event: MessageEvent<RenderRequest>) => {
  const { id, content, copyLabel } = event.data
  try {
    const html = renderMarkdownToHtml(content, copyLabel)
    self.postMessage({ id, ok: true, html })
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
