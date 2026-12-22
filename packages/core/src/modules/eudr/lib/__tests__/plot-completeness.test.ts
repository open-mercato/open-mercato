/** @jest-environment node */
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { refreshPlotSubmissions } from '../plot-completeness'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))

it('rechecks all 101 linked submissions in three queries and flushes once after a plot changes', async () => {
  const scope = { tenantId: 'tenant', organizationId: 'organization' }
  const submissions = Array.from({ length: 101 }, (_, index) => ({
    ...scope, id: 'submission-' + index, originCountry: 'PL', supplierEntityId: 'supplier',
    quantityKg: '12', harvestFrom: '2025-01-01', harvestTo: '2025-01-02', producerName: 'Producer',
    plotIds: ['shared'], completenessScore: 100, missingFields: [],
  }))
  const find = jest.mocked(findWithDecryption)
  find.mockResolvedValueOnce(submissions).mockResolvedValueOnce([{
    id: 'shared', supplierEntityId: 'supplier', isActive: true, originCountry: 'UG',
    geometry: { type: 'Point', coordinates: [10, 12] },
  }])
  const query = {
    selectFrom: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), $if: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue(submissions.slice(0, 100).map(({ id }) => ({ record_id: id }))),
  }
  const em = {
    fork: jest.fn().mockReturnThis(), flush: jest.fn(), getKysely: () => query, isInTransaction: () => false,
  }
  const emitEvent = jest.fn()
  await refreshPlotSubmissions({ ...scope, id: 'shared' }, {
    resolve: <T>(name: string) => (name === 'em' ? em : { emitEvent }) as T,
  })
  expect(find).toHaveBeenCalledTimes(2)
  expect(find.mock.calls[0][2]).toMatchObject({ ...scope, plotIds: { $contains: ['shared'] } })
  expect(query.execute).toHaveBeenCalledTimes(1)
  expect(em.flush).toHaveBeenCalledTimes(1)
  expect(submissions[0].missingFields).toEqual(['geolocation'])
  expect(submissions[100].missingFields).toEqual(['geolocation', 'documents'])
  expect(emitEvent).toHaveBeenCalledTimes(101)
})
