/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { withOrderHoldSlot } from '../orderHoldConcurrency'

function manager(driver: object, max: number, override?: number): EntityManager {
  return {
    getDriver: () => driver,
    config: { get: (name: string) => name === 'driverOptions' ? { max: override } : { max } },
  } as unknown as EntityManager
}

describe('order hold connection budget', () => {
  it('refuses to open a lock transaction if that would take the final connection', async () => {
    const execute = jest.fn()
    await expect(withOrderHoldSlot(manager({}, 1), 'one', execute)).rejects.toMatchObject({ reason: 'deadline' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('times out queued calls on the same driver without ever running them or losing capacity', async () => {
    jest.useFakeTimers()
    try {
      const driver = {}
      const first = manager(driver, 20, 2)
      const second = manager(driver, 20, 2)
      let finish!: () => void
      const pending = new Promise<void>((resolve) => { finish = resolve })
      const running = withOrderHoldSlot(first, 'one', () => pending)
      const execute = jest.fn()
      const waiting = withOrderHoldSlot(second, 'two', execute)
      jest.advanceTimersByTime(15_000)
      await expect(waiting).rejects.toMatchObject({ reason: 'deadline', key: 'two' })
      finish()
      await running
      await expect(withOrderHoldSlot(second, 'three', async () => 'ok')).resolves.toBe('ok')
      expect(execute).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })
})
