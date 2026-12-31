import { releaseCheckoutLinkSlot, reserveCheckoutLinkSlot } from '../payLinkCartSeed'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const link = { id: 'link-1', ...scope }

type LinkRow = { activeReservationCount: number; completionCount: number; isLocked: boolean; maxCompletions: number | null }

function makeDb(row: LinkRow, slotAttempt: number | null = null) {
  const state = { link: { ...row }, slotAttempt }
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[]) => {
      const text = sql.replace(/\s+/g, ' ')
      if (text.includes('active_reservation_count + 1')) {
        const { link: current } = state
        if (current.maxCompletions !== null && current.completionCount + current.activeReservationCount >= current.maxCompletions) return []
        current.activeReservationCount += 1
        current.isLocked = true
        return [{ active_reservation_count: current.activeReservationCount }]
      }
      if (text.includes('SET link_slot_attempt = ? ')) {
        if (state.slotAttempt !== null) return []
        state.slotAttempt = params[0] as number
        return [{ id: params[1] }]
      }
      if (text.includes('SET link_slot_attempt = NULL')) {
        if (state.slotAttempt !== params[3]) return []
        state.slotAttempt = null
        return [{ id: 'session-1' }]
      }
      if (text.includes('GREATEST(active_reservation_count - 1, 0)')) {
        const { link: current } = state
        current.activeReservationCount = Math.max(current.activeReservationCount - 1, 0)
        current.completionCount += params[0] as number
        current.isLocked = current.activeReservationCount > 0
        return []
      }
      throw new Error(`unexpected sql ${text}`)
    }),
  }
  return { state, em }
}

describe('pay-link slot hold (§4.3)', () => {
  it('reserve takes a slot, locks the link and pins the attempt on the session', async () => {
    const { state, em } = makeDb({ activeReservationCount: 0, completionCount: 0, isLocked: false, maxCompletions: 1 })
    await reserveCheckoutLinkSlot(em as never, { link, sessionId: 'session-1', attempt: 2 })
    expect(state.link).toEqual(expect.objectContaining({ activeReservationCount: 1, isLocked: true }))
    expect(state.slotAttempt).toBe(2)
    const [reserveSql] = em.execute.mock.calls[0]
    expect(reserveSql).toMatch(/status = 'active'/)
    expect(reserveSql).toMatch(/completion_count \+ active_reservation_count < max_completions/)
  })

  it('answers 409 link_usage_limit_reached when no slot is left, without touching the session', async () => {
    const { state, em } = makeDb({ activeReservationCount: 1, completionCount: 0, isLocked: true, maxCompletions: 1 })
    await expect(reserveCheckoutLinkSlot(em as never, { link, sessionId: 'session-2', attempt: 1 })).rejects.toEqual(
      expect.objectContaining({ status: 409, body: expect.objectContaining({ code: 'link_usage_limit_reached' }) }),
    )
    expect(state.slotAttempt).toBeNull()
    expect(em.execute).toHaveBeenCalledTimes(1)
  })

  it('refuses to pin a second slot on a session that still holds one', async () => {
    const { state, em } = makeDb({ activeReservationCount: 1, completionCount: 0, isLocked: true, maxCompletions: null }, 1)
    await expect(reserveCheckoutLinkSlot(em as never, { link, sessionId: 'session-1', attempt: 2 })).rejects.toEqual(
      expect.objectContaining({ status: 500, body: expect.objectContaining({ code: 'link_slot_already_held' }) }),
    )
    expect(state.slotAttempt).toBe(1)
    const pinSql = String(em.execute.mock.calls[1][0])
    expect(pinSql).toMatch(/link_slot_attempt IS NULL/)
  })

  it('the last release clears is_locked, and a second release of the same slot decrements nothing', async () => {
    const { state, em } = makeDb({ activeReservationCount: 1, completionCount: 0, isLocked: true, maxCompletions: null }, 2)
    const input = { scope, sessionId: 'session-1', linkId: 'link-1', attempt: 2, completed: false }
    await expect(releaseCheckoutLinkSlot(em as never, input)).resolves.toBe(true)
    await expect(releaseCheckoutLinkSlot(em as never, input)).resolves.toBe(false)
    expect(state.link).toEqual(expect.objectContaining({ activeReservationCount: 0, isLocked: false, completionCount: 0 }))
  })

  it('a release beside a live Phase A reservation keeps the link locked', async () => {
    const { state, em } = makeDb({ activeReservationCount: 2, completionCount: 0, isLocked: true, maxCompletions: null }, 1)
    await releaseCheckoutLinkSlot(em as never, { scope, sessionId: 'session-1', linkId: 'link-1', attempt: 1, completed: false })
    expect(state.link).toEqual(expect.objectContaining({ activeReservationCount: 1, isLocked: true }))
  })

  it('a release of another attempt leaves the hold alone', async () => {
    const { state, em } = makeDb({ activeReservationCount: 1, completionCount: 0, isLocked: true, maxCompletions: null }, 3)
    await expect(releaseCheckoutLinkSlot(em as never, { scope, sessionId: 'session-1', linkId: 'link-1', attempt: 2, completed: false })).resolves.toBe(false)
    expect(state.link.activeReservationCount).toBe(1)
  })

  it('completed promotes the hold to a completion', async () => {
    const { state, em } = makeDb({ activeReservationCount: 1, completionCount: 0, isLocked: true, maxCompletions: 1 }, 1)
    await releaseCheckoutLinkSlot(em as never, { scope, sessionId: 'session-1', linkId: 'link-1', attempt: 1, completed: true })
    expect(state.link).toEqual(expect.objectContaining({ activeReservationCount: 0, completionCount: 1, isLocked: false }))
  })
})
