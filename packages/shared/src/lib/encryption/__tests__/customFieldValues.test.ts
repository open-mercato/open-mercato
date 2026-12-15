import type { EntityManager } from '@mikro-orm/core'
import { decryptCustomFieldValue, encryptCustomFieldValue, resolveTenantEncryptionService } from '../customFieldValues'
import { withRequireWriteDek } from '@open-mercato/shared/lib/testing/encryptionServiceDouble'

const fixedKey = Buffer.alloc(32, 1).toString('base64')

describe('customFieldValues encryption helpers', () => {
  it('caches tenant encryption service per entity manager', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const em = {} as EntityManager
    const first = resolveTenantEncryptionService(em)
    const second = resolveTenantEncryptionService(em)
    expect(first).toBe(second)
    warnSpy.mockRestore()
  })

  it('encrypts and decrypts primitives when enabled', async () => {
    const service = withRequireWriteDek({
      isEnabled: () => true,
      getWriteDek: async () => ({ key: fixedKey }),
      getCurrentReadDek: async () => ({ key: fixedKey }), getReadDeks: async () => [{ key: fixedKey }],
    }) as any
    const cache = new Map<string | null, string | null>()

    const encrypted = await encryptCustomFieldValue('secret', 'tenant-1', service, cache)
    expect(typeof encrypted).toBe('string')
    const decrypted = await decryptCustomFieldValue(encrypted, 'tenant-1', service, cache)
    expect(decrypted).toBe('secret')

    const encryptedNumber = await encryptCustomFieldValue(42, 'tenant-1', service, cache)
    const decryptedNumber = await decryptCustomFieldValue(encryptedNumber, 'tenant-1', service, cache)
    expect(decryptedNumber).toBe(42)
  })

  it('creates a tenant DEK on first encrypt when none exists', async () => {
    let created = false
    const service = withRequireWriteDek({
      isEnabled: () => true,
      getWriteDek: jest.fn(async () => (created ? { key: fixedKey } : null)),
      getCurrentReadDek: jest.fn(async () => (created ? { key: fixedKey } : null)),
      getReadDeks: jest.fn(async () => (created ? [{ key: fixedKey }] : [])),
      createDek: jest.fn(async () => {
        created = true
        return { key: fixedKey }
      }),
    }) as any
    const cache = new Map<string | null, string | null>()

    const encrypted = await encryptCustomFieldValue('secret', 'tenant-1', service, cache)
    expect(typeof encrypted).toBe('string')
    expect(encrypted).not.toBe('secret')
    expect(service.createDek).toHaveBeenCalledTimes(1)

    const decrypted = await decryptCustomFieldValue(encrypted, 'tenant-1', service, cache)
    expect(decrypted).toBe('secret')
  })

  it('preserves reads without an available key and writes without a tenant', async () => {
    const disabledService = withRequireWriteDek({
      isEnabled: () => false,
      getWriteDek: async () => ({ key: fixedKey }),
      getCurrentReadDek: async () => ({ key: fixedKey }), getReadDeks: async () => [{ key: fixedKey }],
    }) as any
    expect(await decryptCustomFieldValue('plain', 'tenant-1', disabledService)).toBe('plain')
    expect(await encryptCustomFieldValue('plain', null, disabledService)).toBe('plain')
  })

  it('preserves text-typed values verbatim when kind is provided (regression: issue #1734)', async () => {
    const service = withRequireWriteDek({
      isEnabled: () => true,
      getWriteDek: async () => ({ key: fixedKey }),
      getCurrentReadDek: async () => ({ key: fixedKey }), getReadDeks: async () => [{ key: fixedKey }],
    }) as any
    const cache = new Map<string | null, string | null>()

    const numericText = await encryptCustomFieldValue('123', 'tenant-1', service, cache)
    const decryptedAsText = await decryptCustomFieldValue(numericText, 'tenant-1', service, cache, { kind: 'text' })
    expect(decryptedAsText).toBe('123')
    expect(typeof decryptedAsText).toBe('string')

    const booleanText = await encryptCustomFieldValue('true', 'tenant-1', service, cache)
    expect(await decryptCustomFieldValue(booleanText, 'tenant-1', service, cache, { kind: 'multiline' })).toBe('true')
    expect(await decryptCustomFieldValue(booleanText, 'tenant-1', service, cache, { kind: 'select' })).toBe('true')
    expect(await decryptCustomFieldValue(booleanText, 'tenant-1', service, cache, { kind: 'currency' })).toBe('true')
    expect(await decryptCustomFieldValue(booleanText, 'tenant-1', service, cache, { kind: 'dictionary' })).toBe('true')
    expect(await decryptCustomFieldValue(booleanText, 'tenant-1', service, cache, { kind: 'email' })).toBe('true')
    expect(await decryptCustomFieldValue(booleanText, 'tenant-1', service, cache, { kind: 'phone' })).toBe('true')
  })

  it('keeps an all-digit phone value a string instead of coercing it to a number (#62)', async () => {
    const service = withRequireWriteDek({
      isEnabled: () => true,
      getWriteDek: async () => ({ key: fixedKey }),
      getCurrentReadDek: async () => ({ key: fixedKey }), getReadDeks: async () => [{ key: fixedKey }],
    }) as any
    const cache = new Map<string | null, string | null>()

    const digitsOnly = await encryptCustomFieldValue('15551234567', 'tenant-1', service, cache)
    const decrypted = await decryptCustomFieldValue(digitsOnly, 'tenant-1', service, cache, { kind: 'phone' })
    expect(decrypted).toBe('15551234567')
    expect(typeof decrypted).toBe('string')

    const formatted = await encryptCustomFieldValue('+1 212 555 1234', 'tenant-1', service, cache)
    expect(await decryptCustomFieldValue(formatted, 'tenant-1', service, cache, { kind: 'phone' })).toBe('+1 212 555 1234')
  })

  it('still parses typed kinds (integer/float/boolean) so legacy round-trip stays correct', async () => {
    const service = withRequireWriteDek({
      isEnabled: () => true,
      getWriteDek: async () => ({ key: fixedKey }),
      getCurrentReadDek: async () => ({ key: fixedKey }), getReadDeks: async () => [{ key: fixedKey }],
    }) as any
    const cache = new Map<string | null, string | null>()

    const encryptedInt = await encryptCustomFieldValue(42, 'tenant-1', service, cache)
    expect(await decryptCustomFieldValue(encryptedInt, 'tenant-1', service, cache, { kind: 'integer' })).toBe(42)

    const encryptedFloat = await encryptCustomFieldValue(3.14, 'tenant-1', service, cache)
    expect(await decryptCustomFieldValue(encryptedFloat, 'tenant-1', service, cache, { kind: 'float' })).toBe(3.14)

    const encryptedBool = await encryptCustomFieldValue(true, 'tenant-1', service, cache)
    expect(await decryptCustomFieldValue(encryptedBool, 'tenant-1', service, cache, { kind: 'boolean' })).toBe(true)
  })

  describe('with a replacement service that has getReadDeks but no getCurrentReadDek', () => {
    const otherKey = Buffer.alloc(32, 2).toString('base64')

    it('reads with the first read key instead of throwing', async () => {
      const service = withRequireWriteDek({
        isEnabled: () => true,
        getWriteDek: async () => ({ key: fixedKey }),
        getReadDeks: jest.fn(async () => [{ key: fixedKey }, { key: otherKey }]),
      }) as any
      const encrypted = await encryptCustomFieldValue('secret', 'tenant-1', service)
      expect(await decryptCustomFieldValue(encrypted, 'tenant-1', service)).toBe('secret')
    })

    it('still opens a value sealed with a later read key', async () => {
      const writer = withRequireWriteDek({
        isEnabled: () => true,
        getWriteDek: async () => ({ key: otherKey }),
      }) as any
      const encrypted = await encryptCustomFieldValue('outage value', 'tenant-1', writer)
      const reader = {
        isEnabled: () => true,
        getReadDeks: async () => [{ key: fixedKey }, { key: otherKey }],
      } as any
      const status: { readKeyAvailable?: boolean } = {}
      expect(await decryptCustomFieldValue(encrypted, 'tenant-1', reader, undefined, { status })).toBe('outage value')
      expect(status.readKeyAvailable).toBeUndefined()
    })

    it('returns the stored value and reports no read key when the list is empty', async () => {
      const writer = withRequireWriteDek({ isEnabled: () => true, getWriteDek: async () => ({ key: fixedKey }) }) as any
      const encrypted = await encryptCustomFieldValue('secret', 'tenant-1', writer)
      const reader = { isEnabled: () => true, getReadDeks: async () => [] } as any
      const status: { readKeyAvailable?: boolean } = {}
      expect(await decryptCustomFieldValue(encrypted, 'tenant-1', reader, undefined, { status })).toBe(encrypted)
      expect(status.readKeyAvailable).toBe(false)
    })
  })
})
