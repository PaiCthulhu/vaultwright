// Seconds to wait after a 429: the body's `retryAfterMs`, else the `Retry-After` header, else 1.
export function retrySeconds(res: Response, data: unknown): number {
  const ms = data !== null && typeof data === 'object' ? (data as { retryAfterMs?: unknown }).retryAfterMs : undefined
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return Math.max(1, Math.ceil(ms / 1000))
  const header = Number(res.headers.get('Retry-After'))
  if (Number.isFinite(header) && header > 0) return Math.ceil(header)
  return 1
}
