import { test, expect, type Page } from '@playwright/test'
import { dismissOnboarding, launchApp } from './helpers'

// Regression: 顶部菜单栏（文件/编辑/…）的下拉面板必须永远压在所有面板之上。
//
// 原实现把面板渲染在标题栏内部（absolute + z-[100]）。它因此受标题栏所在的
// 层叠/裁剪边界约束：后绘制的兄弟面板（侧栏项目列表、聊天面板、终端 z-6、
// 办公室覆盖层 z-10）以及任何 overflow-hidden / backdrop-filter 祖先都能盖住
// 或裁掉它 —— 用户看到的表现就是"点了文件，下拉不见/被遮住"。
//
// 现在面板通过 portal 挂到 <body>，position:fixed，z-index 1000，因此这些用例
// 断言的是结构不变量（portalled + fixed + 顶级 z + 每行 hit-test 命中自己），
// 而不只是"看得见"。

const FILE_MENU = '文件'
const TERMINAL_MENU = '终端'
const EXTENSIONS_MENU = '扩展'
const HELP_MENU = '帮助'
const NEW_FILE = '新建文件'
const NEW_TERMINAL = '新建终端'
const SKILLS_ITEM = '技能'
const PLUGINS_ITEM = '插件'

async function openMenu(win: Page, label: string): Promise<void> {
  await win.locator('[role="menubar"] button', { hasText: label }).first().click()
  await expect(win.locator('[data-titlebar-menu]')).toBeVisible({ timeout: 4000 })
}

test.describe('title bar dropdown layering', () => {
  test('dropdown is portalled, fixed and never covered by panels', async () => {
    test.setTimeout(120000)
    const { app, userData } = await launchApp()
    try {
      const win = await app.firstWindow()
      await win.waitForTimeout(3000)
      await dismissOnboarding(win)

      // Open the terminal panel first — it is the panel that used to sit above
      // the menu (relative z-[6]).
      await win.keyboard.press('Control+j')
      await win.waitForTimeout(1200)

      await openMenu(win, FILE_MENU)

      const layout = await win.evaluate(() => {
        const menu = document.querySelector('[data-titlebar-menu]') as HTMLElement
        const styles = getComputedStyle(menu)
        const anchor = document.querySelectorAll('[role="menubar"] button')[0].getBoundingClientRect()
        const rect = menu.getBoundingClientRect()
        const rows = [...menu.querySelectorAll('button[role="menuitem"]')] as HTMLElement[]
        const covered = rows.filter((row) => {
          const r = row.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + Math.min(30, r.width / 2), r.top + r.height / 2)
          return !hit || !menu.contains(hit)
        })
        return {
          portalled: menu.parentElement === document.body,
          position: styles.position,
          zIndex: Number(styles.zIndex),
          overflowY: styles.overflowY,
          menuRect: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right, width: rect.width },
          anchor: { bottom: anchor.bottom, left: anchor.left },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          coveredRows: covered.length,
          rowCount: rows.length,
        }
      })

      expect(layout.portalled).toBe(true)
      expect(layout.position).toBe('fixed')
      expect(layout.zIndex).toBeGreaterThanOrEqual(1000)
      expect(layout.overflowY).toBe('auto')
      expect(layout.rowCount).toBeGreaterThan(0)
      // Every row must be hit-testable at its own coordinates.
      expect(layout.coveredRows).toBe(0)
      // Anchored right below its button, inside the viewport.
      expect(layout.menuRect.top).toBeGreaterThanOrEqual(layout.anchor.bottom)
      expect(layout.menuRect.top - layout.anchor.bottom).toBeLessThanOrEqual(12)
      expect(Math.abs(layout.menuRect.left - layout.anchor.left)).toBeLessThanOrEqual(2)
      expect(layout.menuRect.bottom).toBeLessThanOrEqual(layout.viewport.height)
      expect(layout.menuRect.right).toBeLessThanOrEqual(layout.viewport.width)

      // Choosing an item runs the action AND closes the panel.
      await win.locator('[data-titlebar-menu] button[role="menuitem"]', { hasText: NEW_FILE }).first().click()
      await expect(win.locator('[data-titlebar-menu]')).toHaveCount(0)
      await expect(win.locator('.monaco-editor').first()).toBeVisible({ timeout: 8000 })

      // Outside click closes; so does Escape.
      await openMenu(win, FILE_MENU)
      await win.mouse.click(Math.round(layout.viewport.width / 2), Math.round(layout.viewport.height / 2))
      await expect(win.locator('[data-titlebar-menu]')).toHaveCount(0)

      await openMenu(win, FILE_MENU)
      await win.keyboard.press('Escape')
      await expect(win.locator('[data-titlebar-menu]')).toHaveCount(0)

      // Hovering a neighbouring menu swaps the panel in place.
      await openMenu(win, FILE_MENU)
      await win.locator('[role="menubar"] button', { hasText: TERMINAL_MENU }).first().hover()
      await expect(win.locator('[data-titlebar-menu]')).toContainText(NEW_TERMINAL)
    } finally {
      await app.close().catch(() => {})
      void userData
    }
  })

  test('dropdown stays inside a short window and scrolls instead of clipping', async () => {
    test.setTimeout(120000)
    const { app } = await launchApp()
    try {
      const win = await app.firstWindow()
      await win.waitForTimeout(3000)
      await dismissOnboarding(win)

      // A short window is where an inline absolute panel used to fall out of the
      // window (and read as "被遮挡").
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].setSize(780, 420)
      })
      await win.waitForTimeout(800)

      await openMenu(win, HELP_MENU)

      const box = await win.evaluate(() => {
        const menu = document.querySelector('[data-titlebar-menu]') as HTMLElement
        const rect = menu.getBoundingClientRect()
        const rows = [...menu.querySelectorAll('button[role="menuitem"]')] as HTMLElement[]
        const last = rows[rows.length - 1].getBoundingClientRect()
        return {
          viewport: { width: window.innerWidth, height: window.innerHeight },
          left: rect.left,
          right: rect.right,
          bottom: rect.bottom,
          maxHeight: getComputedStyle(menu).maxHeight,
          scrollable: menu.scrollHeight > menu.clientHeight,
          lastRowBottom: last.bottom,
        }
      })

      expect(box.left).toBeGreaterThanOrEqual(0)
      expect(box.right).toBeLessThanOrEqual(box.viewport.width)
      expect(box.bottom).toBeLessThanOrEqual(box.viewport.height)
      expect(box.maxHeight).not.toBe('none')
      // Either the last row fits, or the panel scrolls to reach it.
      expect(box.lastRowBottom <= box.viewport.height || box.scrollable).toBe(true)
    } finally {
      await app.close().catch(() => {})
    }
  })

  // 「扩展」菜单 = 扩展能力入口集合：MCP 之外还要能直达技能管理与插件管理。
  test('extensions menu opens the skill manager and the plugin section', async () => {
    test.setTimeout(120000)
    const { app } = await launchApp()
    try {
      const win = await app.firstWindow()
      await win.waitForTimeout(3000)
      await dismissOnboarding(win)

      const dialog = win.locator('[role="dialog"][aria-labelledby="settings-dialog-title"]')
      // 只取左侧导航的活动 tab：部分页面（功能 → 插件分区）内部也有 tab，
      // 不限定 tablist 会命中多个 [aria-selected="true"]。
      const activeTab = dialog.locator('[role="tablist"][aria-label="设置分类"] [role="tab"][aria-selected="true"]')

      // ① 扩展 → 技能：设置直接落在「技能」页
      await openMenu(win, EXTENSIONS_MENU)
      const entries = win.locator('[data-titlebar-menu] button[role="menuitem"]')
      await expect(entries.filter({ hasText: SKILLS_ITEM })).toHaveCount(1)
      await expect(entries.filter({ hasText: PLUGINS_ITEM })).toHaveCount(1)
      await entries.filter({ hasText: SKILLS_ITEM }).click()
      await expect(dialog).toBeVisible({ timeout: 8000 })
      await expect(activeTab).toContainText(SKILLS_ITEM)
      await win.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)

      // ② 扩展 → 插件：落到「功能」页，并滚到插件分区（页面很长，不能只停在顶部）
      await openMenu(win, EXTENSIONS_MENU)
      await win.locator('[data-titlebar-menu] button[role="menuitem"]', { hasText: PLUGINS_ITEM }).click()
      await expect(dialog).toBeVisible({ timeout: 8000 })
      await expect(activeTab).toContainText('功能')
      const pluginSection = win.locator('#settings-feature-plugins')
      await expect(pluginSection).toBeVisible()

      // 深链定位：插件分区不在 tab 顶部，滚过去之后滚动容器一定离开了 top:0。
      await expect
        .poll(
          () =>
            win.evaluate(() => {
              const el = document.getElementById('settings-feature-plugins')
              const pane = el?.closest('[role="tabpanel"]') as HTMLElement | null
              return pane ? pane.scrollTop : 0
            }),
          { timeout: 6000 },
        )
        .toBeGreaterThan(0)
    } finally {
      await app.close().catch(() => {})
    }
  })
})
