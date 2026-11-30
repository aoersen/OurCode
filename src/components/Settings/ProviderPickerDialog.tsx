import { useEffect, useMemo, useRef, useState } from 'react'

import {
  listCatalogProviders,
  type CatalogProvider,
} from '@shared/modelCatalog'
import { PROVIDER_REGISTRY } from '@/services/llm/endpoints'

export type ProviderPick =
  | { kind: 'builtin'; provider: string }
  | { kind: 'catalog'; catalogId: string }

/**
 * 提供商选择器。
 *
 * 旧界面把 200+ 个厂商预设平铺在左侧栏，既挤掉了已保存配置，也让主表单看起来
 * 像一份需要逐项填写的表格。这里收进一个可搜索的弹窗：常用内置提供商一屏可见，
 * 其余厂商预设按需搜索；主表单因此只保留名称、地址、密钥和模型。
 */
export default function ProviderPickerDialog({
  mode,
  onClose,
  onPick,
}: {
  /** create = 新建配置；preset = 给当前配置套用官方地址。 */
  mode: 'create' | 'preset'
  onClose: () => void
  onPick: (pick: ProviderPick) => void
}) {
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const catalog = useMemo(
    () => listCatalogProviders().filter((p) => p.api && p.format !== 'unsupported'),
    [],
  )
  const q = query.trim().toLowerCase()
  const builtin = useMemo(
    () =>
      PROVIDER_REGISTRY.filter(
        (p) => !q || `${p.label} ${p.description} ${p.value}`.toLowerCase().includes(q),
      ),
    [q],
  )
  const matches = useMemo(() => {
    if (!q) return catalog.slice(0, 40)
    return catalog.filter((p) => `${p.name} ${p.api} ${p.id}`.toLowerCase().includes(q)).slice(0, 60)
  }, [catalog, q])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create' ? '选择提供商' : '套用厂商预设'}
      className="fixed inset-0 z-[160] flex items-center justify-center bg-black/55 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="flex max-h-[78vh] w-[min(680px,94vw)] flex-col overflow-hidden rounded-2xl border border-nova-border shadow-2xl"
        style={{ background: 'var(--surface)' }}
      >
        <header className="flex items-start justify-between gap-4 border-b border-nova-border px-5 py-4">
          <div>
            <h2 className="text-[15px] leading-[22px] font-semibold text-nova-text-primary">
              {mode === 'create' ? '选择提供商' : '套用厂商预设'}
            </h2>
            <p className="text-[12px] leading-[18px] text-nova-text-muted">
              {mode === 'create'
                ? '选一个提供商开始填写；地址与建议模型会自动带入。'
                : '预设只会填入官方地址与建议模型，不会改动你的密钥。'}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-nova-text-muted transition-colors hover:bg-nova-hover hover:text-nova-text-primary"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </header>

        <div className="border-b border-nova-border px-5 py-3">
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索提供商名称或 API 地址，例如 deepseek / anthropic / 中转"
            aria-label="搜索提供商"
            className="h-9 w-full rounded-lg border border-nova-border bg-nova-input-bg px-3 text-[13px] text-nova-text-primary outline-none transition-colors focus:border-accent-60 focus:ring-2 focus:ring-accent-15"
          />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {builtin.length > 0 && (
            <section className="mb-5">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-nova-text-muted">
                内置提供商
              </p>
              <div className="grid grid-cols-2 gap-2">
                {builtin.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => onPick({ kind: 'builtin', provider: p.value })}
                    className="flex items-center gap-2.5 rounded-xl border border-nova-border bg-nova-card px-3 py-2.5 text-left transition-colors hover:border-accent-40 hover:bg-nova-hover"
                  >
                    <span
                      aria-hidden="true"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[13px] font-semibold"
                      style={{ background: `${p.color}1f`, color: p.color }}
                    >
                      {p.icon}
                    </span>
                    <span className="min-w-0 flex flex-1 flex-col">
                      <span className="truncate text-[13px] leading-[18px] font-medium text-nova-text-primary">
                        {p.label}
                      </span>
                      <span className="truncate text-[11px] leading-4 text-nova-text-muted">{p.description}</span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <section>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-nova-text-muted">
              厂商预设 · {q ? `${matches.length} 个匹配` : `共 ${catalog.length} 个`}
            </p>
            {matches.length === 0 ? (
              <p className="rounded-lg border border-dashed border-nova-border px-3 py-6 text-center text-[12px] text-nova-text-muted">
                没有匹配的提供商。可以直接关掉弹窗，手动填写 API 地址。
              </p>
            ) : (
              <div className="flex flex-col gap-1">
                {matches.map((p: CatalogProvider) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => onPick({ kind: 'catalog', catalogId: p.id })}
                    className="flex items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-nova-hover"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-nova-hover text-[11px] font-semibold text-nova-text-secondary">
                      {p.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] leading-[18px] text-nova-text-primary">{p.name}</span>
                      <span className="block truncate font-mono text-[11px] leading-4 text-nova-text-muted">{p.api}</span>
                    </span>
                    {p.suggestedModels?.[0] && (
                      <span className="shrink-0 font-mono text-[11px] text-nova-text-muted">{p.suggestedModels[0]}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>

        <footer className="border-t border-nova-border bg-nova-surface px-5 py-2.5 text-[12px] leading-[18px] text-nova-text-muted">
          找不到想要的？关闭后在「API 基础 URL」里手动填写即可。
        </footer>
      </div>
    </div>
  )
}
