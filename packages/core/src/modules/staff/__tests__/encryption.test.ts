import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { StaffTeamMemberAddress } from '../data/entities'
import encryption from '../encryption'
import { readAddressCoordinates, storeAddressCoordinates } from '../lib/addressCoordinates'
import { Migration20261226160500_staff_personal_data_encryption } from '../migrations/Migration20261226160500_staff_personal_data_encryption'
import protectCoordinates from '../upgrades/0.12.0-protect-address-coordinates'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

it('backfills each new protection on pre-existing encryption maps without replacing admin rules', () => {
  const addSql = jest.fn()
  Migration20261226160500_staff_personal_data_encryption.prototype.up.call({ addSql } as never)
  expect(addSql).toHaveBeenCalledWith(expect.stringContaining('add column if not exists "coordinates" jsonb'))
  const rules = encryption.filter(({ entityId }) => entityId !== 'staff:staff_leave_request')
  expect(rules).toHaveLength(9)
  for (const map of rules) {
    expect(addSql).toHaveBeenCalledWith(buildEncryptionMapBackfillSql(map))
    expect(map.fields.every(({ field }) => !['latitude', 'longitude'].includes(field))).toBe(true)
  }
  expect(rules.find(map => map.entityId === 'staff:staff_time_task')?.fields)
    .toEqual([{ field: 'title' }, { field: 'description' }])
})

it('preserves numeric legacy and decrypted coordinates, including zero and partial edits', () => {
  const legacy = { latitude: 0, longitude: 19 }
  const stored = storeAddressCoordinates({ longitude: 20 }, legacy)
  expect(stored).toEqual({ latitude: null, longitude: null, coordinates: { latitude: 0, longitude: 20 } })
  expect(readAddressCoordinates(stored)).toEqual(stored.coordinates)
  expect(readAddressCoordinates({ coordinates: JSON.stringify(legacy) })).toEqual(legacy)
  expect(readAddressCoordinates({ coordinates: 'unreadable' })).toEqual({ latitude: null, longitude: null })
})

function upgradeFixture() {
  const legacy = { ...scope, id: 'address', latitude: 0, longitude: 13 }
  const em = {
    isInTransaction: () => true,
    find: jest.fn(async () => [legacy]),
    nativeUpdate: jest.fn(async () => 1),
  }
  const encryptEntityPayload = jest.fn(async (_entity: string, value: Record<string, unknown>) => ({
    coordinates: encryptWithAesGcm(JSON.stringify(value.coordinates), generateDek()).value as unknown,
  }))
  const container = { resolve: () => ({ encryptEntityPayload }) }
  return { em, legacy, encryptEntityPayload, run: () => protectCoordinates.run({ em, container, ...scope } as never) }
}

it('moves old coordinates only after tenant sealing and a matching scoped write', async () => {
  const { em, legacy, encryptEntityPayload, run } = upgradeFixture()
  await run()
  expect(em.find).toHaveBeenCalledWith(StaffTeamMemberAddress, expect.objectContaining({ ...scope, coordinates: null }),
    expect.objectContaining({ limit: 100, disableIdentityMap: true }))
  expect(encryptEntityPayload).toHaveBeenCalledWith('staff:staff_team_member_address',
    { coordinates: { latitude: 0, longitude: 13 } }, scope.tenantId, scope.organizationId, { em })
  expect(em.nativeUpdate).toHaveBeenCalledWith(StaffTeamMemberAddress,
    { ...legacy, coordinates: null }, expect.objectContaining({ coordinates: expect.anything(), latitude: null, longitude: null }))
  em.nativeUpdate.mockResolvedValueOnce(0)
  await expect(run()).rejects.toThrow('changed')
})

it('preserves legacy floats when no encryption map or write key is active', async () => {
  const { em, encryptEntityPayload, run } = upgradeFixture()
  encryptEntityPayload.mockResolvedValueOnce({ coordinates: { latitude: 0, longitude: 13 } })
  await expect(run()).rejects.toThrow('active encryption map')
  expect(em.nativeUpdate).not.toHaveBeenCalled()
})
