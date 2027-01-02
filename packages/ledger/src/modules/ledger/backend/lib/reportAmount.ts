export type ReportMoney = { amount: string; currencyCode: string }

const REPORT_AMOUNT_PATTERN = /^-?(0|[1-9]\d*)\.\d{4}$/

export function readReportAmount(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const amount = (value as { amount?: unknown }).amount
  return typeof amount === 'string' && REPORT_AMOUNT_PATTERN.test(amount) ? amount : null
}
