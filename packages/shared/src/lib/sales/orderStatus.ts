export function isCancelledOrderStatus(status: string | null | undefined): boolean {
  if (typeof status !== 'string') return false
  const normalized = status.trim()
  return normalized === 'canceled' || normalized === 'cancelled'
}
