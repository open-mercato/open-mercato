export const PICK_WAVE_LIST_CACHE_ALIAS = 'wms.pickWave'

type WaveStatus = 'draft' | 'released' | 'in_progress' | 'completed' | 'cancelled'

type WaveStatusRow = {
  status: string
  deletedAt?: Date | null
}

type WaveStatusRecord = {
  status: WaveStatus
}

export function recomputeWaveStatus(
  wave: WaveStatusRecord,
  tasks: WaveStatusRow[],
  packingTasks: WaveStatusRow[] = [],
): void {
  if (wave.status === 'draft') return
  const active = tasks.filter((task) => !task.deletedAt)
  const livePacking = packingTasks.filter((task) => !task.deletedAt)
  if (active.length === 0 && livePacking.length === 0) return
  if (active.every((task) => task.status === 'cancelled') && livePacking.length === 0) {
    wave.status = 'cancelled'
    return
  }
  const pickStillLive = active.some((task) => task.status === 'open' || task.status === 'in_progress')
  const everyPackingShipped = livePacking.every((task) => task.status === 'shipped')
  if (!pickStillLive && everyPackingShipped) {
    wave.status = 'completed'
    return
  }
  if (active.some((task) => task.status === 'in_progress') || livePacking.length > 0) {
    wave.status = 'in_progress'
    return
  }
  wave.status = 'released'
}
