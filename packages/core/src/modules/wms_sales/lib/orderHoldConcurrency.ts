import type { EntityManager } from '@mikro-orm/postgresql'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'

type LockBudget = { holders: number; waiters: Set<() => void> }
const registryKey = Symbol.for('@open-mercato/wms_sales:order-hold-budgets')
const registry = globalThis as typeof globalThis & { [registryKey]?: WeakMap<object, LockBudget> }
const budgets = registry[registryKey] ??= new WeakMap<object, LockBudget>()

export async function withOrderHoldSlot<T>(em: EntityManager, key: string, work: () => Promise<T>): Promise<T> {
  const driver = em.getDriver?.() ?? em
  const driverOptions = em.config?.get('driverOptions')
  const max = driverOptions?.max ?? em.config?.get('pool')?.max
  const capacity = typeof max === 'number' && Number.isInteger(max) ? Math.floor(max / 2) : 1
  if (capacity < 1) throw new AdvisoryLockUnavailableError('deadline', key)
  let budget = budgets.get(driver)
  if (!budget) {
    budget = { holders: 0, waiters: new Set() }
    budgets.set(driver, budget)
  }
  if (budget.holders < capacity) {
    budget.holders += 1
  } else {
    const { waiters } = budget
    await new Promise<void>((resolve, reject) => {
      const admit = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        waiters.delete(admit)
        reject(new AdvisoryLockUnavailableError('deadline', key))
      }, 15_000)
      waiters.add(admit)
    })
  }
  try {
    return await work()
  } finally {
    const next = budget.waiters.values().next().value
    if (next) {
      budget.waiters.delete(next)
      next()
    } else {
      budget.holders -= 1
    }
  }
}
