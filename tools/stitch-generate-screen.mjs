#!/usr/bin/env node
/**
 * Stitch 屏幕生成脚本 — 目标模式「工作室/指挥台」界面
 *
 * 复用 stitch-design-system.mjs 的 MCP Streamable HTTP 客户端模式，
 * 提供三个子命令：
 *
 *   init      — 握手、查找/新建项目与 LIGHT/DARK 设计系统（幂等），
 *               结果写入 .stitch/metadata.json
 *   generate  — 按增强 prompt 生成屏幕，下载 HTML+截图到 .stitch/designs/
 *   variants  — 对已有屏幕生成布局/配色变体并下载
 *
 * 用法:
 *   STITCH_API_KEY=<key> node tools/stitch-generate-screen.mjs init
 *   STITCH_API_KEY=<key> node tools/stitch-generate-screen.mjs generate \
 *       --ds DARK --prompt <prompt.md> --device DESKTOP
 *   STITCH_API_KEY=<key> node tools/stitch-generate-screen.mjs variants \
 *       <screenId> --count 3 --range EXPLORE --aspects LAYOUT,COLOR_SCHEME
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const STITCH_DIR = join(ROOT, '.stitch')
const DESIGNS_DIR = join(STITCH_DIR, 'designs')
const META_FILE = join(STITCH_DIR, 'metadata.json')

const MCP_URL = 'https://stitch.googleapis.com/mcp'
const PROTOCOL_VERSION = '2025-03-26'
const API_KEY = process.env.STITCH_API_KEY
const PROJECT_TITLE = process.env.STITCH_PROJECT_TITLE || 'OurCode-ide Reskin 2026'

let sessionId = null

async function mcp(method, params = {}, { id = 1, notify = false } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': PROTOCOL_VERSION,
    'X-Goog-Api-Key': API_KEY,
  }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const body = notify
    ? JSON.stringify({ jsonrpc: '2.0', method, params })
    : JSON.stringify({ jsonrpc: '2.0', id, method, params })
  const res = await fetch(MCP_URL, { method: 'POST', headers, body })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (res.status >= 400) throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`)
  if (notify) return null
  const dataLines = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart())
  let msg
  if (dataLines.length) msg = JSON.parse(dataLines[dataLines.length - 1])
  else msg = text.trim() ? JSON.parse(text) : {}
  if (msg.error) throw new Error(`MCP ${method} 错误: ${msg.error.message || JSON.stringify(msg.error)}`)
  return msg.result
}

async function callTool(name, args = {}) {
  const r = await mcp('tools/call', { name, arguments: args })
  if (r?.isError) {
    const text = (r.content || []).map((c) => c.text || '').join('\n')
    throw new Error(`工具 ${name} 执行失败: ${text || 'unknown'}`)
  }
  return r
}

/** 工具结果 → 文本/JSON */
function textToJson(result) {
  const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text || '').join('\n')
  if (!text.trim()) return result
  try { return JSON.parse(text) } catch { return text }
}

/** 提取工具结果中的 HTML / 截图 URL 与描述 */
function extractAssets(result) {
  const content = (result?.content || [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text || '')
    .join('\n')
  const htmlUrl = content.match(/https:\/\/[^\s"']+\.html/)?.[0] || ''
  const shotUrl = content.match(/https:\/\/[^\s"']+\.png/)?.[0] || ''
  return { content, htmlUrl, shotUrl }
}

/** 工具调用统一用裸 projectId（不带 projects/ 前缀） */
function bareId(name) {
  return name.split('/').pop()
}

/** 幂等：握手 + 项目 + 设计系统 */
async function ensureBase() {
  const init = await mcp('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'ourcode-stitch-tool', version: '1.1.0' },
  })
  console.log(`✅ 握手成功: ${init?.serverInfo?.name} ${init?.protocolVersion}`)
  await mcp('notifications/initialized', {}, { notify: true })

  // 项目
  const projectsText = textToJson(await callTool('list_projects', {}))
  const projects = projectsText?.projects || (typeof projectsText === 'string' ? JSON.parse(projectsText).projects : [])
  let project = projects.find((p) => p.title === PROJECT_TITLE)
  if (project) {
    console.log(`📁 复用项目: ${project.title} (${project.name})`)
  } else {
    project = textToJson(await callTool('create_project', { title: PROJECT_TITLE }))
    console.log(`📁 新建项目: ${project.title} (${project.name})`)
  }
  const projectId = bareId(project.name)
  if (!projectId) throw new Error('无法确定 projectId: ' + JSON.stringify(project))

  // 设计系统（复用项目内现有 LIGHT/DARK，缺失才创建）
  const dsRes = textToJson(await callTool('list_design_systems', { projectId }))
  const dsList = dsRes?.designSystems || []
  const DS_NAMES = { LIGHT: 'Vivid Precision', DARK: 'Vivid Precision Dark' }
  const byMode = {}
  for (const [mode, displayName] of Object.entries(DS_NAMES)) {
    let ds = dsList.find((d) => d.designSystem?.displayName === displayName || d.designSystem?.displayName?.includes(mode))
    if (!ds) {
      const theme = {
        colorMode: mode,
        headlineFont: 'PLUS_JAKARTA_SANS',
        bodyFont: 'PLUS_JAKARTA_SANS',
        labelFont: 'PLUS_JAKARTA_SANS',
        roundness: 'ROUND_EIGHT',
        customColor: '#0058BC',
        colorVariant: 'FIDELITY',
      }
      const res = textToJson(await callTool('create_design_system', { designSystem: { displayName, theme } }))
      ds = res?.designSystem ? { name: res.name, designSystem: res.designSystem } : res
      if (ds?.name) {
        await callTool('update_design_system', { name: ds.name, designSystem: { displayName, theme } })
      }
      console.log(`🎨 新建设计系统: ${displayName} → ${ds.name}`)
    } else {
      console.log(`🎨 复用设计系统: ${ds.designSystem?.displayName} → ${ds.name}`)
    }
    byMode[mode] = ds.name
  }

  mkdirSync(STITCH_DIR, { recursive: true })
  writeFileSync(META_FILE, JSON.stringify({ projectId, projectTitle: PROJECT_TITLE, designSystems: byMode, screens: [] }, null, 2) + '\n')
  console.log(`💾 元数据已写入: ${META_FILE}`)
  return { projectId, designSystems: byMode }
}

/** 从 list_screens 取最新屏幕的 HTML/截图 downloadUrl（兜底路径） */
async function latestScreenAssets(projectId) {
  const screensRes = textToJson(await callTool('list_screens', { projectId }))
  const screens = screensRes?.screens || []
  const newest = screens[screens.length - 1]
  if (!newest) return { screenId: null, htmlUrl: '', shotUrl: '' }
  const screenId = bareId(newest.name)
  const htmlUrl = newest.htmlCode?.downloadUrl || ''
  const shotUrl = newest.screenshot?.downloadUrl || newest.thumbnailScreenshot?.downloadUrl || ''
  return { screenId, htmlUrl, shotUrl }
}

/** 从生成/变体响应中解析新屏幕（响应自带 id + 下载链接）
 *  Stitch 响应是 outputComponents 数组，可能包含 designSystem 元数据、
 *  design、suggestions 等多种 component。从每个 component 里找 design.screens。 */
function screenFromResponse(result) {
  const parsed = textToJson(result)
  const components = parsed?.outputComponents || []
  const out = []
  for (const comp of components) {
    const screens = comp?.design?.screens || []
    for (const s of screens) {
      out.push({
        screenId: s.id || bareId(s.name || ''),
        title: s.title || '',
        htmlUrl: s.htmlCode?.downloadUrl || '',
        shotUrl: s.screenshot?.downloadUrl || '',
      })
    }
  }
  return out
}

/** 下载 HTML 与截图到 .stitch/designs/<slug>.{html,png} */
async function downloadAssets(slug, htmlUrl, shotUrl) {
  mkdirSync(DESIGNS_DIR, { recursive: true })
  if (htmlUrl) {
    const html = await (await fetch(htmlUrl)).text()
    writeFileSync(join(DESIGNS_DIR, slug + '.html'), html)
    console.log(`💾 HTML: ${join(DESIGNS_DIR, slug + '.html')}`)
  }
  if (shotUrl) {
    const png = Buffer.from(await (await fetch(shotUrl)).arrayBuffer())
    writeFileSync(join(DESIGNS_DIR, slug + '.png'), png)
    console.log(`💾 截图: ${join(DESIGNS_DIR, slug + '.png')}`)
  }
  return htmlUrl && shotUrl
}

/** 生成屏幕 + 下载产物 */
async function generate(meta, args) {
  const designSystem = meta.designSystems[args.ds] || meta.designSystems.DARK
  const promptFile = args.prompt
  if (!promptFile || !existsSync(promptFile)) throw new Error('需要 --prompt <prompt.md>')
  const prompt = readFileSync(promptFile, 'utf-8')
  console.log(`🎨 生成屏幕（设计系统: ${args.ds} · ${designSystem}）…`)
  const res = await callTool('generate_screen_from_text', {
    projectId: meta.projectId,
    prompt,
    designSystem,
    deviceType: args.device || 'DESKTOP',
  })
  const { content } = extractAssets(res)
  console.log('── Stitch 反馈 ──')
  console.log(content.slice(0, 4000))
  console.log('─────────────────')
  const screens = screenFromResponse(res)
  const screen = screens?.[0]
  if (!screen?.screenId) throw new Error('生成响应中未解析到屏幕')
  console.log(`📄 screenId: ${screen.screenId} · title: ${screen.title || ''}`)
  await downloadAssets(screen.screenId, screen.htmlUrl, screen.shotUrl)
  return { screenId: screen.screenId, htmlUrl: screen.htmlUrl, shotUrl: screen.shotUrl }
}

/** 生成变体 + 下载 */
async function variants(meta, args) {
  const screenId = args.screenId
  if (!screenId) throw new Error('需要 <screenId>')
  const res = await callTool('generate_variants', {
    projectId: meta.projectId,
    selectedScreenIds: [screenId],
    prompt: args.prompt || '探索「多智能体指挥台」的不同布局与配色方向，保持信息层级与可读性',
    variantOptions: {
      variantCount: parseInt(args.count || '3', 10),
      creativeRange: args.range || 'EXPLORE',
      aspects: (args.aspects || 'LAYOUT,COLOR_SCHEME').split(','),
    },
  })
  const { content } = extractAssets(res)
  console.log('── Stitch 反馈 ──')
  console.log(content.slice(0, 4000))
  // 响应中的变体屏幕（通常每个变体一个 screen）
  const screens = screenFromResponse(res)
  for (const s of screens.slice(0, parseInt(args.count || '3', 10))) {
    await downloadAssets(s.screenId + '-variant', s.htmlUrl, s.shotUrl)
  }
  if (screens.length === 0) {
    const { screenId: sid, htmlUrl, shotUrl } = await latestScreenAssets(meta.projectId)
    if (sid) await downloadAssets(sid + '-variant', htmlUrl, shotUrl)
  }
  return { content }
}

/** 按 id 抓取指定屏幕的 HTML/截图（生成响应不稳定时用） */
async function fetchScreen(meta, args) {
  const screenId = args.screenId
  if (!screenId) throw new Error('需要 <screenId>')
  const res = textToJson(await callTool('get_screen', { projectId: meta.projectId, screenId }))
  const s = res?.screen || res
  const title = s.title || screenId
  const htmlUrl = s.htmlCode?.downloadUrl || ''
  const shotUrl = s.screenshot?.downloadUrl || s.thumbnailScreenshot?.downloadUrl || ''
  console.log(`📄 抓取屏幕: ${title} (${screenId})`)
  await downloadAssets(screenId, htmlUrl, shotUrl)
  return { screenId, title, htmlUrl, shotUrl }
}

// ─────────────────────────── CLI ───────────────────────────
const argv = process.argv.slice(2)
const argVal = (name, fallback) => {
  const i = argv.indexOf(name)
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback
}
const sub = argv[0]

if (!API_KEY) {
  console.error('❌ 需要 STITCH_API_KEY 环境变量（或 --api-key）')
  process.exit(1)
}

try {
  if (sub === 'init') {
    await ensureBase()
  } else if (sub === 'generate') {
    const meta = JSON.parse(readFileSync(META_FILE, 'utf-8'))
    const r = await generate(meta, {
      ds: argVal('--ds', 'DARK'),
      prompt: argVal('--prompt', ''),
      device: argVal('--device', 'DESKTOP'),
    })
    // 更新 metadata.screens
    const screens = meta.screens || []
    screens.push({ screenId: r.screenId, ds: argVal('--ds', 'DARK'), htmlUrl: r.htmlUrl, shotUrl: r.shotUrl })
    writeFileSync(META_FILE, JSON.stringify({ ...meta, screens }, null, 2) + '\n')
  } else if (sub === 'fetch') {
    const meta = JSON.parse(readFileSync(META_FILE, 'utf-8'))
    const r = await fetchScreen(meta, { screenId: argv[1] })
    const screens = meta.screens || []
    screens.push({ screenId: r.screenId, title: r.title, htmlUrl: r.htmlUrl, shotUrl: r.shotUrl })
    writeFileSync(META_FILE, JSON.stringify({ ...meta, screens }, null, 2) + '\n')
  } else if (sub === 'variants') {
    const meta = JSON.parse(readFileSync(META_FILE, 'utf-8'))
    await variants(meta, {
      screenId: argv[1],
      count: argVal('--count', '3'),
      range: argVal('--range', 'EXPLORE'),
      aspects: argVal('--aspects', 'LAYOUT,COLOR_SCHEME'),
      prompt: argVal('--prompt', ''),
    })
  } else {
    console.log('用法: init | generate [--ds LIGHT|DARK] [--prompt file.md] [--device DESKTOP] | fetch <screenId> | variants <screenId> [--count N] [--range REFINE|EXPLORE|REIMAGINE] [--aspects A,B]')
  }
} catch (e) {
  console.error('❌ 失败:', e.message)
  process.exit(1)
}
