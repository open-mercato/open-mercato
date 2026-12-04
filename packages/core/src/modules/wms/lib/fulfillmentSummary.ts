export type FulfillmentWaveStatus = 'draft' | 'released' | 'in_progress' | 'completed'

export type FulfillmentSummary = {
  waveStatus: FulfillmentWaveStatus | null
  pickedQuantity: string
  packedQuantity: string
  shippedQuantity: string
}

export type FulfillmentPickInput = {
  status: string
  quantityPicked: string | number | null | undefined
  waveId: string | null
}

export type FulfillmentPackTaskInput = {
  id: string
  status: string
  waveId: string | null
}

export type FulfillmentPackLineInput = {
  packingTaskId: string
  quantityPacked: string | number | null | undefined
}

const LEADING_WAVE_STATUS: readonly FulfillmentWaveStatus[] = [
  'in_progress',
  'released',
  'draft',
  'completed',
]

export const EMPTY_FULFILLMENT_SUMMARY: FulfillmentSummary = {
  waveStatus: null,
  pickedQuantity: '0',
  packedQuantity: '0',
  shippedQuantity: '0',
}

export function readRelationId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id?: unknown }).id
    if (typeof id === 'string' && id.length > 0) return id
  }
  return null
}

function toNumber(value: string | number | null | undefined): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

function formatQuantity(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0'
  const normalized = value.toFixed(4).replace(/\.?0+$/, '')
  return normalized.length > 0 ? normalized : '0'
}

function leadingWaveStatus(statuses: string[]): FulfillmentWaveStatus | null {
  for (const candidate of LEADING_WAVE_STATUS) {
    if (statuses.includes(candidate)) return candidate
  }
  return null
}

export function projectFulfillmentSummary(input: {
  picks: FulfillmentPickInput[]
  waveStatusById: ReadonlyMap<string, string>
  packingTasks: FulfillmentPackTaskInput[]
  lines: FulfillmentPackLineInput[]
}): FulfillmentSummary {
  const livePicks = input.picks.filter((pick) => pick.status !== 'cancelled')
  const waveIds = new Set<string>()
  let picked = 0
  for (const pick of livePicks) {
    picked += toNumber(pick.quantityPicked)
    if (pick.waveId) waveIds.add(pick.waveId)
  }
  for (const task of input.packingTasks) {
    if (task.waveId) waveIds.add(task.waveId)
  }

  const taskStatusById = new Map(input.packingTasks.map((task) => [task.id, task.status]))
  let packed = 0
  let shipped = 0
  for (const line of input.lines) {
    const status = taskStatusById.get(line.packingTaskId)
    if (!status) continue
    const quantity = toNumber(line.quantityPacked)
    packed += quantity
    if (status === 'shipped') shipped += quantity
  }

  const waveStatuses = [...waveIds].map((waveId) => input.waveStatusById.get(waveId) ?? '')
  return {
    waveStatus: leadingWaveStatus(waveStatuses),
    pickedQuantity: formatQuantity(picked),
    packedQuantity: formatQuantity(packed),
    shippedQuantity: formatQuantity(shipped),
  }
}
