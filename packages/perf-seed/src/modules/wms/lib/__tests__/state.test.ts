import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  advanceSeedState,
  computeWmsInputsChecksum,
  createInitialWmsSeedState,
  decideWmsResume,
  readWmsSeedState,
  writeSeedState,
} from '../state'
import { emptyWmsManifestCounts, type WmsSeedIdentity } from '../types'

const BASE_IDENTITY: WmsSeedIdentity = {
  suite: 'wms',
  profile: 'perf-v1',
  tier: 'XS',
  seed: 42,
  anchor: '2026-12-23',
  scale: 1,
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  referenceMode: 'standalone',
}

describe('wms perfSeed state & inputsChecksum', () => {
  it('round-trips seed-state.json atomically and supports resume decisions', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wms-perf-state-'))
    try {
      const checksum = computeWmsInputsChecksum({
        owners: ['33333333-3333-4333-8333-333333333331'],
        encryptionEnabled: false,
        hasExistingPrimaryWarehouse: false,
        referenceMode: 'standalone',
        catalogInputs: { catalog: false, sales: false, customers: false },
      })

      let state = createInitialWmsSeedState({
        identity: BASE_IDENTITY,
        baseline: emptyWmsManifestCounts(),
        inputsChecksum: checksum,
        now: new Date('2026-12-23T00:00:00Z'),
      })
      state = advanceSeedState(state, {
        progress: { topology: 80, profiles: 150 },
        countDelta: { wms_warehouses: 2, wms_warehouse_locations: 80, wms_product_inventory_profiles: 150 },
        now: new Date('2026-12-23T00:01:00Z'),
      })
      await writeSeedState(dir, state)

      const loaded = await readWmsSeedState(dir)
      expect(loaded).toEqual(state)

      // Matching resume succeeds
      const resumed = decideWmsResume(loaded, BASE_IDENTITY, true)
      expect(resumed.kind).toBe('resume')

      // Without --resume fails
      const withoutResume = decideWmsResume(loaded, BASE_IDENTITY, false)
      expect(withoutResume.kind).toBe('error')

      // Switching referenceMode fails
      const wrongMode = decideWmsResume(loaded, { ...BASE_IDENTITY, referenceMode: 'linked' }, true)
      expect(wrongMode.kind).toBe('error')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('changes inputsChecksum when hasExistingPrimaryWarehouse or linked pool fingerprints drift, but ignores machine-local catalogPath', () => {
    const owners = ['33333333-3333-4333-8333-333333333331']
    const poolA = [{
      key: 'catalog_variants',
      source: 'database' as const,
      table: 'catalog_product_variants',
      catalogPath: '/Users/dev1/catalog.json',
      ids: ['v1'],
      rows: [],
      count: 1,
      fingerprint: 'a'.repeat(64),
    }]
    const poolB = [{
      ...poolA[0],
      catalogPath: '/ci/runner/catalog.json',
    }]
    const poolDrifted = [{
      ...poolA[0],
      ids: ['v1', 'v2'],
      count: 2,
      fingerprint: 'b'.repeat(64),
    }]

    const cs1 = computeWmsInputsChecksum({
      owners,
      encryptionEnabled: true,
      hasExistingPrimaryWarehouse: false,
      referenceMode: 'linked',
      catalogInputs: { catalog: true, sales: false, customers: false },
      linkedPools: poolA,
    })
    const cs2 = computeWmsInputsChecksum({
      owners,
      encryptionEnabled: true,
      hasExistingPrimaryWarehouse: false,
      referenceMode: 'linked',
      catalogInputs: { catalog: true, sales: false, customers: false },
      linkedPools: poolB,
    })
    const csPrimaryFlagChanged = computeWmsInputsChecksum({
      owners,
      encryptionEnabled: true,
      hasExistingPrimaryWarehouse: true,
      referenceMode: 'linked',
      catalogInputs: { catalog: true, sales: false, customers: false },
      linkedPools: poolA,
    })
    const csPoolDrifted = computeWmsInputsChecksum({
      owners,
      encryptionEnabled: true,
      hasExistingPrimaryWarehouse: false,
      referenceMode: 'linked',
      catalogInputs: { catalog: true, sales: false, customers: false },
      linkedPools: poolDrifted,
    })

    expect(cs1).toBe(cs2)
    expect(cs1).not.toBe(csPrimaryFlagChanged)
    expect(cs1).not.toBe(csPoolDrifted)
  })
})
