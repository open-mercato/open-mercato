import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerAddress, CustomerEntity } from '../../data/entities'
import { customerReferenceReader, readCustomerDisplayReferences } from '../customerReferenceReader'

jest.mock('@open-mercato/shared/lib/encryption/find')
const em = {} as EntityManager
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const customer = {
  id: 'one', kind: 'company', displayName: 'Example', primaryEmail: 'billing@example.test',
  primaryPhone: '555', ...scope,
}

beforeEach(() => {
  jest.mocked(findWithDecryption).mockReset().mockResolvedValue([customer])
})

it('only reads distinct live customer references in the supplied scope and decrypts with that scope', async () => {
  const values = await readCustomerDisplayReferences(em, scope, { ids: ['one', 'one'], includeEmail: true })
  expect(findWithDecryption).toHaveBeenCalledWith(
    em, CustomerEntity, { ...scope, deletedAt: null, id: { $in: ['one'] } },
    { fields: ['id', 'tenantId', 'organizationId', 'displayName', 'kind', 'primaryEmail'] },
    scope,
  )
  expect(values).toEqual([{ id: 'one', kind: 'company', displayName: 'Example', primaryEmail: 'billing@example.test' }])
})

it('avoids unfiltered lookups for an empty id list', async () => {
  await expect(readCustomerDisplayReferences(em, scope, { ids: [] })).resolves.toEqual([])
  expect(findWithDecryption).not.toHaveBeenCalled()
})

it('limits demo seeds to a bounded list of companies without email', async () => {
  const values = await readCustomerDisplayReferences(em, scope, { sampleCompanies: true })
  expect(findWithDecryption).toHaveBeenCalledWith(
    em, CustomerEntity, { ...scope, deletedAt: null, kind: 'company' },
    { fields: ['id', 'tenantId', 'organizationId', 'displayName', 'kind'], limit: 25, orderBy: { id: 'asc' } },
    scope,
  )
  expect(values).toEqual([{ id: 'one', kind: 'company', displayName: 'Example', primaryEmail: null }])
})

it('preserves the CRM delivery contact when Sales requests a saved address', async () => {
  const address = {
    id: 'address', addressLine1: '10 Main Street', companyName: 'Fixture',
    phone: '+49 30 123456', recipientName: 'Erika',
  }
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(address)
  const snapshot = await customerReferenceReader.resolveAddressSnapshot(em, scope, address.id)
  expect(findOneWithDecryption).toHaveBeenCalledWith(em, CustomerAddress, { ...scope, id: address.id }, undefined, scope)
  expect(snapshot).toMatchObject(address)
})
