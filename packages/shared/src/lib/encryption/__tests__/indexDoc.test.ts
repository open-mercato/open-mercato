import { decryptIndexDocCustomFields, decryptIndexDocForSearch, encryptIndexDocForStorage } from '../indexDoc'
import { decryptCustomFieldValue } from '../customFieldValues'

jest.mock('../customFieldValues', () => ({
  decryptCustomFieldValue: jest.fn(async (value: unknown) => value),
}))

const decryptCustomFieldValueMock = decryptCustomFieldValue as jest.Mock

describe('encryption/indexDoc', () => {
  beforeEach(() => {
    decryptCustomFieldValueMock.mockReset()
    decryptCustomFieldValueMock.mockImplementation(async (value: unknown) => value)
  })

  test('decryptIndexDocCustomFields decrypts cf keys (including arrays)', async () => {
    decryptCustomFieldValueMock.mockImplementation(async (value: unknown) => {
      if (value === 'enc') return 'dec'
      if (value === 'enc2') return 'dec2'
      return value
    })

    const doc = {
      id: '1',
      title: 'Encrypted',
      'cf:secret': 'enc',
      'cf:tags': ['enc2', 'plain'],
      cf_secret: 'enc',
    }

    const out = await decryptIndexDocCustomFields(doc, { tenantId: 't1', organizationId: 'org1' }, {} as any)
    expect(out).toEqual({
      id: '1',
      title: 'Encrypted',
      'cf:secret': 'dec',
      'cf:tags': ['dec2', 'plain'],
      cf_secret: 'dec',
    })
    expect(decryptCustomFieldValueMock).toHaveBeenCalled()
  })

  test('decryptIndexDocCustomFields passes each key its resolved kind (#5968)', async () => {
    const doc = { id: '1', 'cf:note': 'enc', 'cf:count': 'enc', cf_order_ref: 'enc' }
    const kinds = { note: 'text', count: 'integer', 'order-ref': 'text', order_ref: 'text' }

    await decryptIndexDocCustomFields(doc, { tenantId: 't1', organizationId: 'org1' }, {} as any, undefined, kinds)

    expect(decryptCustomFieldValueMock).toHaveBeenCalledTimes(3)
    const kindsPassed = decryptCustomFieldValueMock.mock.calls.map((call) => call[4]?.kind).sort()
    expect(kindsPassed).toEqual(['integer', 'text', 'text'])
  })

  test('decryptIndexDocCustomFields passes a null kind when no map is supplied (#5968)', async () => {
    const doc = { id: '1', 'cf:note': 'enc' }

    await decryptIndexDocCustomFields(doc, { tenantId: 't1', organizationId: 'org1' }, {} as any)

    expect(decryptCustomFieldValueMock).toHaveBeenCalledWith('enc', 't1', {}, undefined, { kind: null })
  })

  test('decryptIndexDocForSearch forwards the kind map to the cf decryption (#5968)', async () => {
    const service = {
      isEnabled: () => true,
      decryptEntityPayload: jest.fn(async () => ({})),
    }

    await decryptIndexDocForSearch(
      'example:todo',
      { id: '1', 'cf:note': 'enc' },
      { tenantId: 't1', organizationId: 'org1' },
      service as any,
      undefined,
      { note: 'multiline' },
    )

    expect(decryptCustomFieldValueMock).toHaveBeenCalledWith(
      'enc', 't1', service, undefined, { kind: 'multiline' },
    )
  })

  test('decryptIndexDocForSearch merges decrypted entity payload and decrypts cf keys', async () => {
    decryptCustomFieldValueMock.mockImplementation(async (value: unknown) => (value === 'enc' ? 'dec' : value))

    const service = {
      isEnabled: () => true,
      decryptEntityPayload: jest.fn(async (_entityId: string, _payload: Record<string, unknown>) => ({
        title: 'Plain',
      })),
    }

    const out = await decryptIndexDocForSearch(
      'example:todo',
      { id: '1', title: 'Encrypted', 'cf:secret': 'enc' },
      { tenantId: 't1', organizationId: 'org1' },
      service as any,
    )

    expect(out.title).toBe('Plain')
    expect(out['cf:secret']).toBe('dec')
    expect(service.decryptEntityPayload).toHaveBeenCalledWith(
      'example:todo',
      expect.any(Object),
      't1',
      'org1',
    )
  })

  test('decryptIndexDocForSearch decrypts customer entity when indexing customer profiles', async () => {
    const service = {
      isEnabled: () => true,
      decryptEntityPayload: jest.fn(async (entityId: string) => (entityId === 'customers:customer_entity' ? { display_name: 'Plain' } : {})),
    }

    const out = await decryptIndexDocForSearch(
      'customers:customer_person_profile',
      { id: '1', display_name: 'Encrypted' },
      { tenantId: 't1', organizationId: 'org1' },
      service as any,
    )

    expect(out.display_name).toBe('Plain')
    expect(service.decryptEntityPayload).toHaveBeenCalledWith(
      'customers:customer_entity',
      expect.any(Object),
      't1',
      'org1',
    )
  })

  test('encryptIndexDocForStorage encrypts entity fields using the configured map', async () => {
    const service = {
      isEnabled: () => true,
      encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
        ...payload,
        resultTitle: 'enc',
      })),
    }

    const out = await encryptIndexDocForStorage(
      'vector:vector_search',
      { resultTitle: 'plain' },
      { tenantId: 't1', organizationId: 'org1' },
      service as any,
    )

    expect(out.resultTitle).toBe('enc')
    expect(service.encryptEntityPayload).toHaveBeenCalledWith(
      'vector:vector_search',
      expect.any(Object),
      't1',
      'org1',
      { requireEncryption: true },
    )
  })

  test('encryptIndexDocForStorage delegates to encryptEntityPayload with requireEncryption even when service.isEnabled() is false', async () => {
    const err = new Error('encryption unavailable')
    const service = {
      isEnabled: () => false,
      encryptEntityPayload: jest.fn(async () => {
        throw err
      }),
    }

    await expect(
      encryptIndexDocForStorage(
        'vector:vector_search',
        { resultTitle: 'plain' },
        { tenantId: 't1', organizationId: 'org1' },
        service as any,
      ),
    ).rejects.toBe(err)

    expect(service.encryptEntityPayload).toHaveBeenCalledWith(
      'vector:vector_search',
      expect.any(Object),
      't1',
      'org1',
      { requireEncryption: true },
    )
  })

  test('encryptIndexDocForStorage fails closed on the secondary customers:customer_entity call', async () => {
    const err = new Error('encryption unavailable')
    const service = {
      isEnabled: () => false,
      encryptEntityPayload: jest.fn(async (entityId: string, payload: Record<string, unknown>) => {
        if (entityId === 'customers:customer_entity') throw err
        return payload
      }),
    }

    await expect(
      encryptIndexDocForStorage(
        'customers:customer_person_profile',
        { display_name: 'Acme' },
        { tenantId: 't1', organizationId: 'org1' },
        service as any,
      ),
    ).rejects.toBe(err)

    expect(service.encryptEntityPayload).toHaveBeenCalledWith(
      'customers:customer_entity',
      expect.any(Object),
      't1',
      'org1',
      { requireEncryption: true },
    )
  })
})
