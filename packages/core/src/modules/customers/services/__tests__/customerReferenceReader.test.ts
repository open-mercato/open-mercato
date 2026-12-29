import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerAddress } from '../../data/entities'
import { customerReferenceReader } from '../customerReferenceReader'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

it('preserves the CRM delivery contact when Sales requests a saved address', async () => {
  const scope = { tenantId: 'tenant', organizationId: 'organization' }
  const em = {} as EntityManager
  const address = {
    id: 'address', addressLine1: '10 Main Street', companyName: 'Fixture',
    phone: '+49 30 123456', recipientName: 'Erika',
  }
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(address)
  const snapshot = await customerReferenceReader.resolveAddressSnapshot(em, scope, address.id)
  expect(findOneWithDecryption).toHaveBeenCalledWith(em, CustomerAddress, { ...scope, id: address.id }, undefined, scope)
  expect(snapshot).toMatchObject(address)
})
