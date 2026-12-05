import { canonicalizeResourceTag } from '@open-mercato/shared/lib/crud/cache'
import { PICK_WAVE_LIST_CACHE_ALIAS, recomputeWaveStatus } from '../waveStatus'

function wave(status: 'draft' | 'released' | 'in_progress' | 'completed' | 'cancelled' = 'released') {
  return { status }
}

describe('recomputeWaveStatus', () => {
  it('stays in progress when a shipped packing task leaves another order open', () => {
    const record = wave('in_progress')
    recomputeWaveStatus(
      record,
      [{ status: 'done' }, { status: 'open' }],
      [{ status: 'shipped' }],
    )
    expect(record.status).toBe('in_progress')
  })

  it('completes when every packing task is shipped and no pick is still open', () => {
    const record = wave('in_progress')
    recomputeWaveStatus(
      record,
      [{ status: 'done' }, { status: 'short' }],
      [{ status: 'shipped' }],
    )
    expect(record.status).toBe('completed')
  })

  it('returns to released while picks are open and no packing task exists', () => {
    const record = wave('in_progress')
    recomputeWaveStatus(record, [{ status: 'open' }], [])
    expect(record.status).toBe('released')
  })

  it('completes a wave of zero-quantity shorts that never created packing', () => {
    const record = wave('in_progress')
    recomputeWaveStatus(record, [{ status: 'short' }], [])
    expect(record.status).toBe('completed')
  })

  it('cancels a wave whose picks are all cancelled and that has no packing task', () => {
    const record = wave('released')
    recomputeWaveStatus(record, [{ status: 'cancelled' }], [])
    expect(record.status).toBe('cancelled')
  })
})

describe('pick wave list cache alias', () => {
  it('canonicalizes to the wave collection tag', () => {
    expect(canonicalizeResourceTag(PICK_WAVE_LIST_CACHE_ALIAS)).toBe('wms.pick.wave')
    expect(canonicalizeResourceTag('PickWave')).toBe('pick.wave')
  })
})
