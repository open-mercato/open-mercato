export type DeliverySelectionTicket = {
  deliveryId: string
  generation: number
}

export type DeliverySelectionTracker = {
  begin: (deliveryId: string) => DeliverySelectionTicket
  isCurrent: (ticket: DeliverySelectionTicket) => boolean
}

export function createDeliverySelectionTracker(): DeliverySelectionTracker {
  let generation = 0
  let currentDeliveryId: string | null = null
  return {
    begin(deliveryId) {
      generation += 1
      currentDeliveryId = deliveryId
      return { deliveryId, generation }
    },
    isCurrent(ticket) {
      return ticket.generation === generation && ticket.deliveryId === currentDeliveryId
    },
  }
}

export type LoadSelectedDeliveryOptions<TDetail> = {
  tracker: DeliverySelectionTracker
  deliveryId: string
  fetchDetail: (deliveryId: string) => Promise<TDetail | null>
  onStart: () => void
  onLoaded: (detail: TDetail) => void
  onError: () => void
  onSettled: () => void
}

export async function loadSelectedDelivery<TDetail>({
  tracker,
  deliveryId,
  fetchDetail,
  onStart,
  onLoaded,
  onError,
  onSettled,
}: LoadSelectedDeliveryOptions<TDetail>): Promise<void> {
  const ticket = tracker.begin(deliveryId)
  onStart()
  try {
    const detail = await fetchDetail(deliveryId)
    if (!tracker.isCurrent(ticket)) return
    if (detail) {
      onLoaded(detail)
    } else {
      onError()
    }
  } catch {
    if (tracker.isCurrent(ticket)) onError()
  } finally {
    if (tracker.isCurrent(ticket)) onSettled()
  }
}

export function uniqueDeliveryIds(deliveryIds: Array<string | null | undefined>): string[] {
  const unique = new Set<string>()
  for (const deliveryId of deliveryIds) {
    if (typeof deliveryId === 'string' && deliveryId.length > 0) unique.add(deliveryId)
  }
  return Array.from(unique)
}

export type LoadDeliveryRefreshOptions<TDetail extends { id: string }> = {
  refreshWebhook: () => Promise<unknown>
  refreshDeliveries: () => Promise<unknown>
  fetchDetail: (deliveryId: string) => Promise<TDetail | null>
  deliveryIds: Array<string | null | undefined>
}

export async function loadDeliveryRefresh<TDetail extends { id: string }>({
  refreshWebhook,
  refreshDeliveries,
  fetchDetail,
  deliveryIds,
}: LoadDeliveryRefreshOptions<TDetail>): Promise<Map<string, TDetail>> {
  const [, , details] = await Promise.all([
    refreshWebhook(),
    refreshDeliveries(),
    Promise.all(uniqueDeliveryIds(deliveryIds).map((deliveryId) => fetchDetail(deliveryId))),
  ])
  const detailMap = new Map<string, TDetail>()
  for (const detail of details) {
    if (detail) detailMap.set(detail.id, detail)
  }
  return detailMap
}
