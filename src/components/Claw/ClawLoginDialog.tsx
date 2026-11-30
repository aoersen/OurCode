import { useEffect, useState } from 'react'

import { useI18n } from '@/i18n/useI18n'
import { CLAW_CHANNELS } from '@shared/claw'
import { useClawStore } from '@/stores/clawStore'
import ClawChannelIcon from './ClawChannelIcon'
import { useQrDataUrl } from './useQrDataUrl'

/**
 * 扫码登录弹窗（微信）。
 *
 * 协议返回的是一段登录链接，必须本地画成二维码才有用——之前面板只显示链接，
 * 用户点「扫码登录」后既看不到码也不知道在等什么，最后只看到一句失败。
 * 这里补齐完整状态机：取码 / 等待扫码 / 已扫码待确认 / 配对码 / 失败重试 /
 * 登录成功，并且失败时给出可执行的下一步，而不是让用户干等。
 *
 * 关闭弹窗只是隐藏，不会中断登录；重新打开还能接着看同一张码。
 */
export default function ClawLoginDialog() {
  const t = useI18n()
  const channelId = useClawStore((s) => s.loginDialog)
  const close = useClawStore((s) => s.closeLoginDialog)
  const ui = useClawStore((s) => (channelId ? s.channels[channelId] : undefined))
  const hub = useClawStore((s) => s.hub)
  const configs = useClawStore((s) => s.configs)
  const startLogin = useClawStore((s) => s.startLogin)
  const logout = useClawStore((s) => s.logout)
  const submitVerifyCode = useClawStore((s) => s.submitVerifyCode)
  const setChannelEnabled = useClawStore((s) => s.setChannelEnabled)

  const [code, setCode] = useState('')
  const [copied, setCopied] = useState(false)

  const meta = channelId ? CLAW_CHANNELS.find((c) => c.id === channelId) : undefined
  const enabled = channelId ? (configs.find((c) => c.id === channelId)?.enabled ?? false) : false
  const state = ui?.state ?? 'stopped'
  const qrUrl = ui?.qrUrl ?? null
  const qr = useQrDataUrl(qrUrl)

  useEffect(() => {
    setCode('')
    setCopied(false)
  }, [channelId])

  useEffect(() => {
    if (!channelId) return undefined
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault()
        close()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [channelId, close])

  if (!channelId || !meta) return null

  const connected = state === 'connected'
  const loggingIn = state === 'loggingIn'
  const accountId = channelId ? hub?.channels.find((c) => c.id === channelId)?.accountId : undefined
  const error = ui?.notice ?? ui?.lastError ?? null
  const statusText = connected
    ? t('claw.loginStatusConnected')
    : ui?.verifyBlocked
      ? t('claw.loginStatusVerifyBlocked')
      : ui?.needVerifyCode
        ? t('claw.loginStatusVerify')
        : ui?.scanned
          ? t('claw.loginStatusScanned')
          : qrUrl
            ? t('claw.loginStatusWaiting')
            : loggingIn
              ? t('claw.loginStatusPreparing')
              : error
                ? t('claw.loginStatusFailed')
                : t('claw.loginStatusIdle')

  const copyLink = () => {
    if (!qrUrl) return
    void navigator.clipboard?.writeText(qrUrl).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('claw.loginTitle', { name: meta.label })}
      className="fixed inset-0 z-[170] flex items-center justify-center bg-black/55 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div
        className="flex w-[min(560px,92vw)] flex-col overflow-hidden rounded-2xl border border-nova-border shadow-2xl"
        style={{ background: 'var(--surface)' }}
      >
        <header className="flex items-start gap-3 border-b border-nova-border px-5 py-4">
          <ClawChannelIcon id={meta.id} color={meta.brandColor} size={36} radius={11} />
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] leading-[22px] font-semibold text-nova-text-primary">
              {t('claw.loginTitle', { name: meta.label })}
            </h2>
            <p className="text-[12px] leading-[18px] text-nova-text-muted">{t('claw.loginSubtitle')}</p>
          </div>
          <button
            type="button"
            aria-label={t('claw.loginClose')}
            onClick={close}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-nova-text-muted transition-colors hover:bg-nova-hover hover:text-nova-text-primary"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </header>

        <div className="flex gap-5 px-5 py-5">
          {/* 二维码舞台：固定白底，避免深色主题影响识别 */}
          <div className="flex h-[236px] w-[236px] shrink-0 items-center justify-center overflow-hidden rounded-xl border border-nova-border bg-white">
            {connected ? (
              <div className="flex flex-col items-center gap-2 text-[#0b7a3e]">
                <span className="flex h-14 w-14 items-center justify-center rounded-full" style={{ background: '#e8f8ef' }}>
                  <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m5 12 4.5 4.5L19 7" />
                  </svg>
                </span>
                <span className="text-[13px] font-semibold">{t('claw.loginStatusConnected')}</span>
              </div>
            ) : qr.dataUrl ? (
              <img src={qr.dataUrl} alt={t('claw.loginQrAlt')} className="h-[220px] w-[220px]" />
            ) : qrUrl ? (
              <div className="flex flex-col items-center gap-2 px-4 text-center text-[12px] leading-[18px] text-[#4b5563]">
                <span className="h-5 w-5 animate-spin rounded-full border-2 border-[#9ca3af] border-t-transparent" />
                {t('claw.loginQrRendering')}
              </div>
            ) : loggingIn ? (
              <div className="flex flex-col items-center gap-2 px-4 text-center text-[12px] leading-[18px] text-[#4b5563]">
                <span className="h-5 w-5 animate-spin rounded-full border-2 border-[#9ca3af] border-t-transparent" />
                {t('claw.loginStatusPreparing')}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2 px-6 text-center text-[#6b7280]">
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <rect x="3" y="3" width="7" height="7" rx="1" />
                  <rect x="14" y="3" width="7" height="7" rx="1" />
                  <rect x="3" y="14" width="7" height="7" rx="1" />
                  <path d="M14 14h3v3h-3zM20 14v.01M14 20v.01M20 20v.01" />
                </svg>
                <span className="text-[12px] leading-[18px]">{t('claw.loginQrIdle')}</span>
              </div>
            )}
          </div>

          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span
                  className="inline-block h-2 w-2 rounded-full"
                  style={{
                    background: connected
                      ? 'var(--success)'
                      : error
                        ? 'var(--error)'
                        : loggingIn
                          ? 'var(--warning)'
                          : 'var(--text-muted)',
                  }}
                />
                <span className="text-[13px] leading-[18px] font-medium text-nova-text-primary">{statusText}</span>
              </div>
              {connected ? (
                <p className="text-[12px] leading-[18px] text-nova-text-secondary">
                  {accountId
                    ? t('claw.loginSuccessDesc', { account: accountId })
                    : t('claw.loginSuccessNoAccount')}
                </p>
              ) : (
                <ol className="mt-1 flex flex-col gap-1 text-[12px] leading-[18px] text-nova-text-secondary">
                  <li>1. {t('claw.loginStep1')}</li>
                  <li>2. {t('claw.loginStep2')}</li>
                  <li>3. {t('claw.loginStep3')}</li>
                </ol>
              )}
            </div>

            {ui?.needVerifyCode && !connected && (
              <div className="flex flex-col gap-1.5 rounded-lg border border-nova-border bg-nova-input-bg px-2.5 py-2">
                <span className="text-[12px] leading-[18px] text-nova-text-secondary">{t('claw.loginVerifyHint')}</span>
                <div className="flex items-center gap-2">
                  <input
                    aria-label={t('claw.verifyCodePlaceholder')}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && code.trim()) {
                        void submitVerifyCode(channelId, code.trim())
                        setCode('')
                      }
                    }}
                    placeholder={t('claw.verifyCodePlaceholder')}
                    className="h-8 w-full min-w-0 flex-1 rounded-md border border-nova-border bg-nova-card px-2 font-mono text-[13px] text-nova-text-primary outline-none focus:border-accent-60"
                    autoFocus
                  />
                  <button
                    type="button"
                    disabled={!code.trim()}
                    onClick={() => {
                      void submitVerifyCode(channelId, code.trim())
                      setCode('')
                    }}
                    className="h-8 shrink-0 rounded-md px-2.5 text-[12px] font-medium disabled:opacity-40"
                    style={{ background: 'var(--bg-selected)', color: 'var(--accent-text)' }}
                  >
                    {t('claw.submit')}
                  </button>
                </div>
              </div>
            )}

            {qr.error && qrUrl && (
              <p className="text-[12px] leading-[18px] text-error">
                {t('claw.loginQrError')}
              </p>
            )}
            {qrUrl && !connected && (
              <button type="button" onClick={copyLink} className="self-start text-[11px] text-nova-text-muted hover:text-accent-text">
                {copied ? t('claw.copied') : t('claw.copyLink')}
              </button>
            )}

            {error && !connected && (
              <p className="rounded-lg border border-error-20 bg-error-10 px-2.5 py-1.5 text-[12px] leading-[18px] text-error">
                {error}
              </p>
            )}

            <div className="mt-auto flex flex-wrap items-center gap-2">
              {connected ? (
                <>
                  <button
                    type="button"
                    onClick={() => void logout(channelId)}
                    className="h-8 rounded-lg border border-nova-border bg-nova-hover px-3 text-[12px] font-medium text-nova-text-secondary hover:text-nova-text-primary"
                  >
                    {t('claw.logout')}
                  </button>
                  <button
                    type="button"
                    onClick={close}
                    className="h-8 rounded-lg px-3 text-[12px] font-medium text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    {t('claw.loginDone')}
                  </button>
                </>
              ) : (
                <>
                  {!enabled ? (
                    <button
                      type="button"
                      onClick={() => void setChannelEnabled(channelId, true)}
                      className="h-8 rounded-lg px-3 text-[12px] font-medium text-white"
                      style={{ background: 'var(--accent)' }}
                    >
                      {t('claw.enableAndScan')}
                    </button>
                  ) : loggingIn ? null : (
                    <button
                      type="button"
                      onClick={() => void startLogin(channelId)}
                      className="h-8 rounded-lg px-3 text-[12px] font-medium text-white"
                      style={{ background: 'var(--accent)' }}
                    >
                      {qrUrl || error ? t('claw.loginRetry') : t('claw.loginGetQr')}
                    </button>
                  )}
                  {loggingIn && (
                    <button
                      type="button"
                      onClick={() => void logout(channelId)}
                      className="h-8 rounded-lg border border-nova-border bg-nova-hover px-3 text-[12px] font-medium text-nova-text-secondary hover:text-nova-text-primary"
                    >
                      {t('claw.loginCancel')}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {!enabled && (
          <footer className="border-t border-nova-border bg-nova-surface px-5 py-2.5 text-[12px] leading-[18px] text-nova-text-muted">
            {t('claw.loginNeedEnable')}
          </footer>
        )}
      </div>
    </div>
  )
}
