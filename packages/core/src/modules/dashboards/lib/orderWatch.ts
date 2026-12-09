export type WatchedOrder = { id: string; orderNumber: string; customerId?: string | null }

export function compareOrderWatch(reviewedIds: string[], current: WatchedOrder[]) {
  const reviewed = new Set(reviewedIds)
  const matches = new Set(current.map((record) => record.id))
  return {
    added: current.filter((record) => !reviewed.has(record.id)),
    still: current.filter((record) => reviewed.has(record.id)),
    exitedIds: [...reviewed].filter((id) => !matches.has(id)),
  }
}

export function isOrderWatchGoal(goal: string) {
  const text = goal.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase().replace(/ł/g, 'l')
  if (/\b(unpaid|not (?:yet )?paid|nieoplacon\w*|niezaplacon\w*|nie (?:sa )?(?:oplacon|zaplacon)\w*|no pagad\w*|nicht bezahlt\w*)\b|미결제/.test(text)) return false
  const asksForPaid = /\b(paid|oplacon\w*|zaplacon\w*|pagad\w*|bezahlt\w*)\b|결제/.test(text)
  const waiting = /unshipp|not (?:yet )?(?:sent|shipped)|(?:pending|awaiting) (?:dispatch|shipment)|waiting .*ship|niewyslan|nie (?:zostaly )?wyslan|czeka\w* .*wysyl|sin enviar|pendientes? de envio|nicht versand|unversandt|미배송|발송 대기/.test(text)
  return asksForPaid && waiting
}

export function requestedWatchHours(goal: string) {
  const match = goal.match(/(\d+)\s*(?:h(?:ours?)?\b|godz|horas?|stunden|시간)/i)
  const hours = match ? Number(match[1]) : 48
  return hours >= 1 && hours <= 8760 ? hours : 48
}
