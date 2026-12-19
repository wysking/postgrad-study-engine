/**
 * Defensive wrapper for `presentationMeta` tool cards.
 * Guarantees lossless JSON, <= 8 KiB UTF-8, and never throws into a tool call.
 */
export const CARD_MAX_BYTES = 8 * 1024

export function toolCard(build, maxBytes = CARD_MAX_BYTES) {
  return (args, value) => {
    try {
      const view = build(args, value)
      if (!view || typeof view !== 'object') return {}
      const text = JSON.stringify(view)
      if (text === undefined || Buffer.byteLength(text, 'utf8') > maxBytes) return {}
      return { 'dsh-go/view': JSON.parse(text) }
    } catch {
      return {}
    }
  }
}
