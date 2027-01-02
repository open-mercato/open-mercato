import {
  createDeliverySelectionTracker,
  loadDeliveryRefresh,
  loadSelectedDelivery,
  uniqueDeliveryIds,
} from '../delivery-detail-loading'

type Detail = { id: string; status: string }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createSelectionState() {
  const state = { visible: null as Detail | null, loading: false, errors: 0 }
  const callbacks = {
    onStart: () => { state.loading = true },
    onLoaded: (detail: Detail) => { state.visible = detail },
    onError: () => { state.errors += 1 },
    onSettled: () => { state.loading = false },
  }
  return { state, callbacks }
}

describe('loadSelectedDelivery', () => {
  it('keeps the newest selection visible when the older response resolves last', async () => {
    const tracker = createDeliverySelectionTracker()
    const { state, callbacks } = createSelectionState()
    const responseA = deferred<Detail | null>()
    const responseB = deferred<Detail | null>()
    const fetchDetail = jest.fn((deliveryId: string) => (deliveryId === 'a' ? responseA.promise : responseB.promise))

    const openA = loadSelectedDelivery({ tracker, deliveryId: 'a', fetchDetail, ...callbacks })
    const openB = loadSelectedDelivery({ tracker, deliveryId: 'b', fetchDetail, ...callbacks })

    responseB.resolve({ id: 'b', status: 'delivered' })
    await openB
    expect(state.visible?.id).toBe('b')
    expect(state.loading).toBe(false)

    responseA.resolve({ id: 'a', status: 'failed' })
    await openA
    expect(state.visible?.id).toBe('b')
    expect(state.loading).toBe(false)
    expect(state.errors).toBe(0)
  })

  it('keeps loading and error state on the newest selection', async () => {
    const tracker = createDeliverySelectionTracker()
    const { state, callbacks } = createSelectionState()
    const responseA = deferred<Detail | null>()
    const responseB = deferred<Detail | null>()
    const fetchDetail = jest.fn((deliveryId: string) => (deliveryId === 'a' ? responseA.promise : responseB.promise))

    const openA = loadSelectedDelivery({ tracker, deliveryId: 'a', fetchDetail, ...callbacks })
    const openB = loadSelectedDelivery({ tracker, deliveryId: 'b', fetchDetail, ...callbacks })

    responseA.reject(new Error('network'))
    await openA
    expect(state.errors).toBe(0)
    expect(state.loading).toBe(true)

    responseB.resolve(null)
    await openB
    expect(state.errors).toBe(1)
    expect(state.loading).toBe(false)
    expect(state.visible).toBeNull()
  })

  it('treats a repeated selection of the same delivery as a new generation', async () => {
    const tracker = createDeliverySelectionTracker()
    const { state, callbacks } = createSelectionState()
    const first = deferred<Detail | null>()
    const second = deferred<Detail | null>()
    const fetchDetail = jest.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    const openFirst = loadSelectedDelivery({ tracker, deliveryId: 'a', fetchDetail, ...callbacks })
    const openSecond = loadSelectedDelivery({ tracker, deliveryId: 'a', fetchDetail, ...callbacks })

    second.resolve({ id: 'a', status: 'delivered' })
    await openSecond
    first.resolve({ id: 'a', status: 'pending' })
    await openFirst

    expect(state.visible?.status).toBe('delivered')
  })
})

describe('uniqueDeliveryIds', () => {
  it('drops empty and duplicate ids', () => {
    expect(uniqueDeliveryIds(['a', undefined, 'a', null, '', 'b'])).toEqual(['a', 'b'])
  })
})

describe('loadDeliveryRefresh', () => {
  function createReads() {
    const started: string[] = []
    const pending: Array<() => void> = []
    const track = <T>(label: string, value: T) => () => {
      started.push(label)
      return new Promise<T>((resolve) => { pending.push(() => resolve(value)) })
    }
    const fetchDetail = (deliveryId: string) => track(`detail:${deliveryId}`, { id: deliveryId, status: 'delivered' })()
    return {
      started,
      releaseAll: () => pending.splice(0).forEach((release) => release()),
      refreshWebhook: track('webhook', undefined),
      refreshDeliveries: track('deliveries', undefined),
      fetchDetail,
    }
  }

  it('starts three unique reads together when the selected delivery is the test delivery', async () => {
    const reads = createReads()
    const refresh = loadDeliveryRefresh({ ...reads, deliveryIds: ['a', 'a'] })

    expect(reads.started).toEqual(['webhook', 'deliveries', 'detail:a'])
    reads.releaseAll()
    const detailMap = await refresh
    expect(Array.from(detailMap.keys())).toEqual(['a'])
  })

  it('starts four reads together for distinct selected and test deliveries', async () => {
    const reads = createReads()
    const refresh = loadDeliveryRefresh({ ...reads, deliveryIds: ['a', 'b'] })

    expect(reads.started).toEqual(['webhook', 'deliveries', 'detail:a', 'detail:b'])
    reads.releaseAll()
    const detailMap = await refresh
    expect(Array.from(detailMap.keys())).toEqual(['a', 'b'])
  })

  it('skips missing details from the result map', async () => {
    const detailMap = await loadDeliveryRefresh<Detail>({
      refreshWebhook: async () => undefined,
      refreshDeliveries: async () => undefined,
      fetchDetail: async (deliveryId) => (deliveryId === 'a' ? null : { id: deliveryId, status: 'delivered' }),
      deliveryIds: ['a', 'b', undefined],
    })
    expect(Array.from(detailMap.keys())).toEqual(['b'])
  })
})
