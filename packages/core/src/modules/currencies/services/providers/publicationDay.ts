import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import type { ExchangeRate } from '../../data/entities'

export const NBP_TABLE_C_SOURCE = 'NBP'
export const RAIFFEISEN_SOURCE = 'Raiffeisen Bank Polska'
const warsawSources = [NBP_TABLE_C_SOURCE, RAIFFEISEN_SOURCE]
const timeZone = 'Europe/Warsaw'

function warsawMidnight(day: Date): Date {
  return fromZonedTime(day.toISOString().slice(0, 10), timeZone)
}

export function publicationDayFilter(days: Date[], source?: string) {
  const utc = { date: days.length === 1 ? days[0] : { $in: days } }
  if (!days.length || (source && !warsawSources.includes(source))) return utc

  const earliest = days[days.length - 1]
  const tomorrow = new Date(days[0])
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
  return {
    $or: [
      utc,
      { source: { $in: warsawSources }, date: { $gte: warsawMidnight(earliest), $lt: warsawMidnight(tomorrow) } },
    ],
  }
}

export function publicationDay(rate: ExchangeRate): number {
  return warsawSources.includes(rate.source)
    ? Date.parse(formatInTimeZone(rate.date, timeZone, 'yyyy-MM-dd'))
    : rate.date.getTime()
}

export function latestPublications(rates: ExchangeRate[]): ExchangeRate[] {
  const latest = new Map<string, ExchangeRate>()
  for (const rate of rates) {
    const key = JSON.stringify([rate.source, rate.type])
    const current = latest.get(key)
    if (!current || rate.date > current.date) latest.set(key, rate)
  }
  return Array.from(latest.values()).sort((left, right) => {
    const sourceOrder = warsawSources.indexOf(left.source) - warsawSources.indexOf(right.source)
    return sourceOrder || left.source.localeCompare(right.source, 'en') || (left.type ?? '').localeCompare(right.type ?? '', 'en')
  })
}
