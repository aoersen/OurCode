/**
 * Inter-session message header shared by send_message / receiveInboundMessage
 * and the office panels.
 *
 * The header is localized with the configured prompt language: Chinese writes
 * 「[来自会话「<title>」的会话间消息]」, English writes
 * `[Inter-session message from session "<title>"]`. Parsing accepts both forms
 * so a session created under one prompt language keeps being recognized after
 * the preference changes (and mixed-language multi-window setups still work).
 */
const HEADER = String.raw`^\[(?:来自会话「(.+?)」的会话间消息|Inter-session message from session "(.+?)")\]`

/** Header + the blank line that separates it from the body. */
export const INBOUND_RE = new RegExp(`${HEADER}\\n\\n?`)

/** Sender session title, or undefined when the message is not an inbound one. */
export function inboundSenderTitle(content: string): string | undefined {
  const m = new RegExp(HEADER).exec(content)
  return m?.[1] || m?.[2] || undefined
}

/** True when the message carries the inter-session header. */
export function isInboundMessage(content: string): boolean {
  return new RegExp(HEADER).test(content)
}

/** Remove the inter-session header (and its blank line) from a message body. */
export function stripInboundHeader(content: string): string {
  return content.replace(INBOUND_RE, '')
}
