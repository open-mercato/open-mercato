import type { EntityManager } from '@mikro-orm/postgresql'
import { toDecimal, type DecimalValue } from '@open-mercato/shared/lib/decimal'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { Scope } from '../commands/shared'
import { InventoryMovement, InventoryBalance } from '../data/entities'
import { buildBucketKey } from './inventoryPolicy'

function relationId(relation: { id: string } | string) {
  return typeof relation === 'string' ? relation : relation.id
}

function balanceKey(balance: InventoryBalance) {
  return buildBucketKey({
    warehouseId: relationId(balance.warehouse),
    locationId: relationId(balance.location),
    catalogVariantId: balance.catalogVariantId,
    lotId: balance.lot ? relationId(balance.lot) : null,
    serialNumber: balance.serialNumber,
  })
}

type StockLayer = { date: Date; quantity: DecimalValue }
type StockChange = {
  source?: string
  target?: string
  quantity: DecimalValue
  receivedAt: Date
  startsCycle: boolean
}

function addLayer(layers: StockLayer[], layer: StockLayer) {
  const latest = layers.at(-1)
  layers.push(layer)
  if (latest && layer.date < latest.date) {
    layers.sort((left, right) => left.date.getTime() - right.date.getTime())
  }
}

function applyChange(layers: Map<string, StockLayer[]>, change: StockChange) {
  const source = change.source ? layers.get(change.source) : undefined
  const target = change.target && !change.startsCycle ? layers.get(change.target) ?? [] : []
  let remaining = change.quantity
  while (source?.length && remaining.gt(0)) {
    const oldest = source[0]
    const quantity = oldest.quantity.lt(remaining) ? oldest.quantity : remaining
    if (change.target) addLayer(target, { date: oldest.date, quantity })
    remaining = remaining.minus(quantity)
    oldest.quantity = oldest.quantity.minus(quantity)
    if (oldest.quantity.eq(0)) source.shift()
  }
  if (!change.target) return
  if (remaining.gt(0)) addLayer(target, { date: change.receivedAt, quantity: remaining })
  layers.set(change.target, target)
}

export async function loadReceivedAtByBucket(
  em: EntityManager,
  balances: InventoryBalance[],
  scope: Scope,
  strategy: 'fifo' | 'lifo',
): Promise<Map<string, Date>> {
  const dates = new Map<string, Date>()
  const stocked = balances.filter((balance) => Number(balance.quantityOnHand) > 0)
  if (stocked.length === 0) return dates
  const warehouseId = relationId(stocked[0].warehouse)
  const catalogVariantId = stocked[0].catalogVariantId
  const filter = { ...scope, warehouse: warehouseId, catalogVariantId, deletedAt: null }
  const onHand = new Map(stocked.map((balance) => [balanceKey(balance), toDecimal(balance.quantityOnHand)]))
  const needed = new Set(onHand.keys())
  const changes: StockChange[] = []
  const rewound = new Map<string, DecimalValue>()
  const zero = toDecimal(0)
  let loadedSources = false
  const limit = 100
  for (let offset = 0; needed.size > 0; offset += limit) {
    const movements = await findWithDecryption(em, InventoryMovement, {
      ...filter,
      quantity: { $ne: '0' },
    }, { orderBy: { createdAt: 'desc', id: 'desc' }, limit, offset }, scope)
    for (const movement of movements) {
      const keyFor = (locationId: string) => buildBucketKey({
        warehouseId,
        locationId,
        catalogVariantId,
        lotId: movement.lot ? relationId(movement.lot) : null,
        serialNumber: movement.serialNumber,
      })
      const delta = toDecimal(movement.quantity)
      const origin = delta.lt(0) ? movement.locationTo : movement.locationFrom
      const destination = delta.lt(0) ? movement.locationFrom : movement.locationTo
      const from = origin ? keyFor(relationId(origin)) : undefined
      const to = destination ? keyFor(relationId(destination)) : undefined
      if (from === to || delta.eq(0)) continue
      const quantity = delta.abs()
      const target = to && needed.has(to) ? to : undefined
      if (target && from) {
        if (!loadedSources && !onHand.has(from)) {
          const sources = await findWithDecryption(em, InventoryBalance, {
            ...filter, quantityOnHand: { $gt: '0' },
          }, {}, scope)
          for (const balance of sources) onHand.set(balanceKey(balance), toDecimal(balance.quantityOnHand))
          loadedSources = true
        }
        needed.add(from)
      }
      const source = from && needed.has(from) ? from : undefined
      if (from) rewound.set(from, (rewound.get(from) ?? zero).plus(quantity))
      if (to) rewound.set(to, (rewound.get(to) ?? zero).minus(quantity))
      if (!target && !source) continue
      const startsCycle = !!target && (onHand.get(target) ?? zero).plus(rewound.get(target) ?? zero).lte(0)
      if (target && startsCycle) needed.delete(target)
      changes.push({ source, target, quantity, receivedAt: movement.receivedAt, startsCycle })
      if (!needed.size) break
    }
    if (movements.length < limit) break
  }
  const layers = new Map<string, StockLayer[]>()
  for (const change of changes.reverse()) applyChange(layers, change)
  for (const balance of stocked) {
    const key = balanceKey(balance)
    const layer = layers.get(key)?.at(strategy === 'fifo' ? 0 : -1)
    if (layer) dates.set(key, layer.date)
  }
  return dates
}

export async function resolveReceivedAtForBalance(
  em: EntityManager,
  balance: InventoryBalance,
  scope: Scope,
  fallback: Date,
): Promise<Date> {
  const dates = await loadReceivedAtByBucket(em, [balance], scope, 'fifo')
  return dates.get(balanceKey(balance)) ?? fallback
}
