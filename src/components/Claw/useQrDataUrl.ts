import { useEffect, useState } from 'react'

interface QrDataUrlState {
  dataUrl: string | null
  error: string | null
}

/**
 * 把一段文本（微信协议返回的二维码链接）在本地渲染成 PNG data URL。
 *
 * 二维码必须由本地库生成：把链接丢给第三方二维码服务既泄露登录链接，也违反
 * 渲染进程的 CSP（img-src 只允许 self / data:）。`qrcode` 按需动态引入，
 * 只有真正打开扫码登录时才加载。
 */
export function useQrDataUrl(value: string | null | undefined, size = 236): QrDataUrlState {
  const [state, setState] = useState<QrDataUrlState>({ dataUrl: null, error: null })

  useEffect(() => {
    if (!value) {
      setState({ dataUrl: null, error: null })
      return undefined
    }
    let cancelled = false
    setState({ dataUrl: null, error: null })
    void import('qrcode')
      .then((mod) =>
        mod.toDataURL(value, {
          errorCorrectionLevel: 'M',
          type: 'image/png',
          margin: 1,
          width: size,
          // 固定深色码点 + 白底：浅色主题下用主题色会降低扫码识别率。
          color: { dark: '#101114', light: '#ffffff' },
        }),
      )
      .then((dataUrl) => {
        if (!cancelled) setState({ dataUrl, error: null })
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ dataUrl: null, error: err instanceof Error ? err.message : String(err) })
      })
    return () => {
      cancelled = true
    }
  }, [value, size])

  return state
}
