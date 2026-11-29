/**
 * Shared markdown → HTML core (marked + highlight.js).
 *
 * Extracted from MarkdownRenderer so the same renderer can run:
 *  - synchronously in the renderer for normal-sized messages, and
 *  - in a Web Worker (`markdown.worker.ts`) for very large messages, where the
 *    hljs pass would otherwise block the UI thread for hundreds of ms.
 *
 * DOMPurify stays in the renderer: sanitizing needs a DOM. The worker returns
 * raw marked+hljs HTML which the caller must sanitize before injecting it.
 */
import { marked } from 'marked'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import go from 'highlight.js/lib/languages/go'
import graphql from 'highlight.js/lib/languages/graphql'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import less from 'highlight.js/lib/languages/less'
import makefile from 'highlight.js/lib/languages/makefile'
import markdown from 'highlight.js/lib/languages/markdown'
import objectivec from 'highlight.js/lib/languages/objectivec'
import perl from 'highlight.js/lib/languages/perl'
import php from 'highlight.js/lib/languages/php'
import properties from 'highlight.js/lib/languages/properties'
import python from 'highlight.js/lib/languages/python'
import ruby from 'highlight.js/lib/languages/ruby'
import rust from 'highlight.js/lib/languages/rust'
import scala from 'highlight.js/lib/languages/scala'
import scss from 'highlight.js/lib/languages/scss'
import shell from 'highlight.js/lib/languages/shell'
import sql from 'highlight.js/lib/languages/sql'
import swift from 'highlight.js/lib/languages/swift'
import typescript from 'highlight.js/lib/languages/typescript'
import vbnet from 'highlight.js/lib/languages/vbnet'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import { MATERIAL_PATHS } from './icons/materialPaths'

const LANGUAGES: Array<[string, Parameters<typeof hljs.registerLanguage>[1]]> = [
  ['bash', bash], ['c', c], ['cpp', cpp], ['csharp', csharp], ['css', css],
  ['diff', diff], ['dockerfile', dockerfile], ['go', go], ['graphql', graphql],
  ['ini', ini], ['java', java], ['javascript', javascript], ['json', json],
  ['kotlin', kotlin], ['less', less], ['makefile', makefile], ['markdown', markdown],
  ['objectivec', objectivec], ['perl', perl], ['php', php], ['properties', properties],
  ['python', python], ['ruby', ruby], ['rust', rust], ['scala', scala], ['scss', scss],
  ['shell', shell], ['sql', sql], ['swift', swift], ['typescript', typescript],
  ['vbnet', vbnet], ['xml', xml], ['yaml', yaml],
]
for (const [name, def] of LANGUAGES) hljs.registerLanguage(name, def)

export const escapeHtml = (s: string): string => s
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;')

/** 连字图标字体的本地替代：把 Material Symbols 轮廓直接内联进 HTML 字符串，
    离线/局域网部署时图标不会退化成 "content_copy" 这样的字面文本。 */
const msIconSvg = (name: string): string =>
  `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true" focusable="false" data-icon="${name}"><path d="${MATERIAL_PATHS[name] ?? ''}"/></svg>`

type MarkdownRendererInstance = InstanceType<typeof marked.Renderer>

function baseRenderer(copyLabel: string): MarkdownRendererInstance {
  const renderer = new marked.Renderer()
  // Accepts both the newer object form {text, lang} and the legacy
  // (code, infostring) form.
  renderer.code = function (...args: any[]) {
    const first = args[0]
    const text = typeof first === 'object' ? first.text : first
    const lang = typeof first === 'object' ? first.lang : args[1]
    const language = lang && hljs.getLanguage(lang) ? lang : 'plaintext'
    // 'plaintext' is not a registered highlight.js language (it's only an
    // internal auto-detect marker), so hljs.highlight would throw for it. For
    // absent/unknown fence languages, escape the raw text — a missing highlight
    // is a visual degrade, never an error.
    const highlighted = language === 'plaintext'
      ? escapeHtml(text)
      : hljs.highlight(text, { language }).value
    // NOTE: no inline onclick here — blocked by CSP and an injection vector.
    // Copy is handled via event delegation in the container.
    return `<div class="code-block"><div class="code-header"><span class="code-lang">${language}</span><button class="copy-btn" data-copy title="${copyLabel}" aria-label="${copyLabel}">${msIconSvg('content_copy')}</button></div><pre><code class="hljs language-${language}">${highlighted}</code></pre></div>`
  }
  return renderer
}

/** Renderers are per copy-label (the label is localized) and reused. */
const rendererByLabel = new Map<string, MarkdownRendererInstance>()

function rendererFor(copyLabel: string): MarkdownRendererInstance {
  const cached = rendererByLabel.get(copyLabel)
  if (cached) return cached
  const renderer = baseRenderer(copyLabel)
  rendererByLabel.set(copyLabel, renderer)
  return renderer
}

/** Full markdown render with syntax highlighting. Output is UNSANITIZED. */
export function renderMarkdownToHtml(content: string, copyLabel: string): string {
  return marked.parse(content, {
    gfm: true,
    breaks: true,
    renderer: rendererFor(copyLabel),
  }) as string
}

/**
 * Per-call renderer that rewrites relative image hrefs (file preview). The
 * chat path never uses this — its output is context-dependent and therefore
 * not cached/offloaded.
 */
export function renderMarkdownToHtmlWithImageRewriter(
  content: string,
  copyLabel: string,
  resolveHref: (href: string) => string,
): string {
  const renderer = baseRenderer(copyLabel)
  // Preserve the code-block override from the shared renderer.
  renderer.image = function (...args: any[]) {
    const first = args[0]
    const href = typeof first === 'object' ? (first.href as string) : (args[0] as string)
    const title = typeof first === 'object' ? (first.title as string | undefined) : (args[1] as string | undefined)
    const text = typeof first === 'object' ? (first.text as string) : (args[2] as string)
    const escapeAttr = (s: string) => s.replace(/"/g, '&quot;')
    const titleAttr = title ? ` title="${escapeAttr(title)}"` : ''
    return `<img src="${escapeAttr(resolveHref(href))}" alt="${escapeAttr(text)}"${titleAttr}>`
  }
  return marked.parse(content, { gfm: true, breaks: true, renderer }) as string
}
