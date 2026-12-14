/**
 * Web-search adapter credentials were masked on the wire and stored in the
 * clear: `module_configs.value` held every tenant's SERP, Exa and Firecrawl key
 * as plaintext JSON. Masking protects the browser and does nothing for the row.
 *
 * These pin the three properties that make the fix trustworthy: the ciphertext
 * really is unreadable, only DECLARED secrets are touched, and a deployment
 * without encryption degrades visibly rather than silently.
 */
import { asValue, createContainer } from 'awilix'
import { generateDek, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  canEncryptSecrets,
  decryptAdapterSecrets,
  describeSecretsWithoutKey,
  encryptAdapterSecrets,
  type AdapterSecretFields,
} from '../secretStorage'
import { withRequireWriteDek } from '@open-mercato/shared/lib/testing/encryptionServiceDouble'

const FIELDS: AdapterSecretFields = {
  serp: [
    { name: 'apiKey', secret: true },
    { name: 'endpoint' },
  ],
  'model-native': [{ name: 'maxResults' }],
}

const containerWith = (dek: string | null, enabled = true) =>
  ({
    resolve: (name: string) => {
      if (name !== 'tenantEncryptionService') throw new Error(`unexpected resolve: ${name}`)
      return withRequireWriteDek({
        isEnabled: () => enabled,
        getWriteDek: async () => (dek ? { key: dek } : null),
        getReadDeks: async () => (dek ? [{ key: dek }] : []),
        createDek: async () => null,
      })
    },
  }) as never

describe('adapter secret storage', () => {
  const dek = generateDek()

  it('makes the stored key unreadable and round-trips it', async () => {
    const container = containerWith(dek)
    const options = { serp: { apiKey: 'sk-live-abc123', endpoint: 'https://serp.example' } }

    const { adapterOptions: stored, encrypted } = await encryptAdapterSecrets(
      container,
      'tenant-1',
      options,
      FIELDS,
    )

    expect(encrypted).toBe(true)
    const storedKey = (stored.serp as Record<string, unknown>).apiKey as string
    expect(storedKey).not.toBe('sk-live-abc123')
    expect(storedKey).not.toContain('sk-live')

    const back = await decryptAdapterSecrets(container, 'tenant-1', stored, FIELDS)
    expect((back.serp as Record<string, unknown>).apiKey).toBe('sk-live-abc123')
  })

  it('touches only the fields the adapter declared secret', async () => {
    const container = containerWith(dek)
    const { adapterOptions: stored } = await encryptAdapterSecrets(
      container,
      'tenant-1',
      { serp: { apiKey: 'sk-live', endpoint: 'https://serp.example' }, 'model-native': { maxResults: 5 } },
      FIELDS,
    )
    // A non-secret field encrypted by accident becomes unreadable to anyone
    // reading the row for diagnostics, for no gain.
    expect((stored.serp as Record<string, unknown>).endpoint).toBe('https://serp.example')
    expect((stored['model-native'] as Record<string, unknown>).maxResults).toBe(5)
  })

  it('does not double-encrypt on a re-save', async () => {
    // The settings PUT restores unchanged secrets from the stored row, so on
    // every save most values arrive already encrypted.
    const container = containerWith(dek)
    const first = await encryptAdapterSecrets(container, 't', { serp: { apiKey: 'sk' } }, FIELDS)
    const second = await encryptAdapterSecrets(container, 't', first.adapterOptions, FIELDS)

    expect((second.adapterOptions.serp as Record<string, unknown>).apiKey).toBe(
      (first.adapterOptions.serp as Record<string, unknown>).apiKey,
    )
    const back = await decryptAdapterSecrets(container, 't', second.adapterOptions, FIELDS)
    expect((back.serp as Record<string, unknown>).apiKey).toBe('sk')
  })

  it('rejects the save with a 503 when there is no key under the default reject policy', async () => {
    const container = containerWith(null)
    await expect(encryptAdapterSecrets(container, 't', { serp: { apiKey: 'sk' } }, FIELDS)).rejects.toMatchObject({
      status: 503,
      body: { code: 'ENCRYPTION_UNAVAILABLE' },
    })
    expect(await canEncryptSecrets(container, 't')).toBe(false)
  })

  it('saves without a key when the payload holds no secret value', async () => {
    const container = containerWith(null)
    const result = await encryptAdapterSecrets(container, 't', { serp: { endpoint: 'https://serp.example', apiKey: '' } }, FIELDS)
    expect((result.adapterOptions.serp as Record<string, unknown>).endpoint).toBe('https://serp.example')
  })

  it('reports the degradation instead of hiding it when there is no key under the plaintext policy', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    try {
      const container = containerWith(null)
      const result = await encryptAdapterSecrets(container, 't', { serp: { apiKey: 'sk' } }, FIELDS)

      // Storing plaintext is survivable; believing it is encrypted is not.
      expect(result.encrypted).toBe(false)
      expect((result.adapterOptions.serp as Record<string, unknown>).apiKey).toBe('sk')
      expect(await canEncryptSecrets(container, 't')).toBe(false)
    } finally {
      delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    }
  })

  it('reports the degradation when encryption is switched off entirely', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    try {
      const container = containerWith(dek, false)
      expect(await canEncryptSecrets(container, 't')).toBe(false)
      expect((await encryptAdapterSecrets(container, 't', { serp: { apiKey: 'sk' } }, FIELDS)).encrypted).toBe(
        false,
      )
    } finally {
      delete process.env.TENANT_DATA_ENCRYPTION
    }
  })

  it('passes through a plaintext key written before this shipped', async () => {
    // Dropping it would break a working adapter to prove a point.
    const container = containerWith(dek)
    const back = await decryptAdapterSecrets(container, 't', { serp: { apiKey: 'legacy-plain' } }, FIELDS)
    expect((back.serp as Record<string, unknown>).apiKey).toBe('legacy-plain')
  })

  it('survives an absent encryption service', async () => {
    const container = {
      resolve: () => {
        throw new Error('not registered')
      },
    } as never
    expect(await canEncryptSecrets(container, 't')).toBe(false)
    expect(
      (await decryptAdapterSecrets(container, 't', { serp: { apiKey: 'x' } }, FIELDS)).serp,
    ).toEqual({ apiKey: 'x' })
  })

  it('ignores an adapter with no declared secrets and a malformed entry', async () => {
    const container = containerWith(dek)
    const { adapterOptions } = await encryptAdapterSecrets(
      container,
      't',
      { unknownAdapter: { apiKey: 'sk' }, broken: null },
      FIELDS,
    )
    expect((adapterOptions.unknownAdapter as Record<string, unknown>).apiKey).toBe('sk')
    expect(adapterOptions.broken).toBeNull()
  })

  describe('after a tenant key rotation (#10655)', () => {
    const oldDek = generateDek()
    const newDek = generateDek()
    const rotatedContainer = (readKeys: string[]) =>
      ({
        resolve: (name: string) => {
          if (name !== 'tenantEncryptionService') throw new Error(`unexpected resolve: ${name}`)
          return withRequireWriteDek({
            isEnabled: () => true,
            getWriteDek: async () => ({ key: newDek }),
            createDek: async () => null,
            getReadDeks: async () => readKeys.map((key) => ({ key })),
          })
        },
      }) as never

    async function sealedUnderOldKey(): Promise<Record<string, unknown>> {
      const { adapterOptions } = await encryptAdapterSecrets(containerWith(oldDek), 't', { serp: { apiKey: 'sk-old' } }, FIELDS)
      return adapterOptions
    }

    it('reads a credential sealed under a still-readable older key and re-seals it under the current key', async () => {
      const stored = await sealedUnderOldKey()
      const container = rotatedContainer([newDek, oldDek])

      const read = await decryptAdapterSecrets(container, 't', stored, FIELDS)
      expect((read.serp as Record<string, unknown>).apiKey).toBe('sk-old')

      const resaved = await encryptAdapterSecrets(container, 't', read, FIELDS, read)
      expect(resaved.unreadableStoredSecret).toBeUndefined()
      const back = await decryptAdapterSecrets(rotatedContainer([newDek]), 't', resaved.adapterOptions, FIELDS)
      expect((back.serp as Record<string, unknown>).apiKey).toBe('sk-old')
    })

    it('re-seals a raw older-key envelope instead of wrapping the ciphertext', async () => {
      const stored = await sealedUnderOldKey()
      const resaved = await encryptAdapterSecrets(rotatedContainer([newDek, oldDek]), 't', stored, FIELDS, stored)
      const back = await decryptAdapterSecrets(rotatedContainer([newDek]), 't', resaved.adapterOptions, FIELDS)
      expect((back.serp as Record<string, unknown>).apiKey).toBe('sk-old')
    })

    it('refuses to rewrite a retained credential no read key opens, and returns the input untouched', async () => {
      const stored = await sealedUnderOldKey()
      const container = rotatedContainer([newDek])
      const read = await decryptAdapterSecrets(container, 't', stored, FIELDS)
      expect((read.serp as Record<string, unknown>).apiKey).toBe((stored.serp as Record<string, unknown>).apiKey)

      const result = await encryptAdapterSecrets(container, 't', read, FIELDS, read)
      expect(result.unreadableStoredSecret).toBe(true)
      expect(result.adapterOptions).toBe(read)
    })

    it('accepts an explicitly supplied replacement for an unreadable credential', async () => {
      const stored = await sealedUnderOldKey()
      const container = rotatedContainer([newDek])
      const read = await decryptAdapterSecrets(container, 't', stored, FIELDS)

      const result = await encryptAdapterSecrets(container, 't', { serp: { apiKey: 'sk-new' } }, FIELDS, read)
      expect(result.unreadableStoredSecret).toBeUndefined()
      const back = await decryptAdapterSecrets(container, 't', result.adapterOptions, FIELDS)
      expect((back.serp as Record<string, unknown>).apiKey).toBe('sk-new')
    })
  })

  describe('against the real TenantDataEncryptionService under its bootstrap DI name', () => {
    // The helper used to resolve `tenantDataEncryptionService`, a name nothing
    // registers: the resolve threw, the catch returned null, and every key was
    // written in plaintext while the mocks above — keyed by the same wrong name —
    // stayed green. This wires the service exactly as core bootstrap does.
    const originalToggle = process.env.TENANT_DATA_ENCRYPTION
    beforeEach(() => {
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
    })
    afterEach(() => {
      if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    })

    const bootstrapContainer = (tenantId: string, existingDek: string | null) => {
      const deks = new Map<string, string>()
      if (existingDek) deks.set(tenantId, existingDek)
      const toDek = (id: string) => {
        const key = deks.get(id)
        return key ? { tenantId: id, key, fetchedAt: Date.now() } : null
      }
      const kms = {
        isHealthy: () => true,
        getTenantDek: jest.fn(async (id: string) => toDek(id)),
        createTenantDek: jest.fn(async (id: string) => {
          deks.set(id, generateDek())
          return toDek(id)
        }),
      }
      const service = new TenantDataEncryptionService({} as never, { kms: kms as never })
      const container = createContainer()
      container.register({ tenantEncryptionService: asValue(service) })
      return { container: container as never, kms, deks }
    }

    it('stores a declared secret as an iv:ct:tag:v1 envelope', async () => {
      const tenantId = `tenant-envelope-${Date.now()}`
      const { container, deks } = bootstrapContainer(tenantId, generateDek())

      const { adapterOptions: stored, encrypted } = await encryptAdapterSecrets(
        container,
        tenantId,
        { serp: { apiKey: 'sk-live-real', endpoint: 'https://serp.example' } },
        FIELDS,
      )

      expect(encrypted).toBe(true)
      const storedKey = (stored.serp as Record<string, unknown>).apiKey as string
      expect(storedKey).toMatch(/^[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:v1$/)
      expect(isEncryptedPayloadShape(storedKey)).toBe(true)
      expect(storedKey).not.toContain('sk-live')
      expect(deks.get(tenantId)).toBeDefined()
      expect(await canEncryptSecrets(container, tenantId)).toBe(true)

      const back = await decryptAdapterSecrets(container, tenantId, stored, FIELDS)
      expect((back.serp as Record<string, unknown>).apiKey).toBe('sk-live-real')
    })

    it('reads a legacy plaintext key and re-seals it on the next save', async () => {
      const tenantId = `tenant-legacy-${Date.now()}`
      const { container } = bootstrapContainer(tenantId, generateDek())
      const legacyRow = { serp: { apiKey: 'legacy-plain' } }

      const read = await decryptAdapterSecrets(container, tenantId, legacyRow, FIELDS)
      expect((read.serp as Record<string, unknown>).apiKey).toBe('legacy-plain')

      const { adapterOptions: resaved, encrypted } = await encryptAdapterSecrets(
        container,
        tenantId,
        read,
        FIELDS,
      )
      expect(encrypted).toBe(true)
      const sealed = (resaved.serp as Record<string, unknown>).apiKey as string
      expect(isEncryptedPayloadShape(sealed)).toBe(true)
      const back = await decryptAdapterSecrets(container, tenantId, resaved, FIELDS)
      expect((back.serp as Record<string, unknown>).apiKey).toBe('legacy-plain')
    })

    it('provisions a DEK on first save, but never from the preview', async () => {
      const tenantId = `tenant-fresh-${Date.now()}`
      const { container, kms } = bootstrapContainer(tenantId, null)

      expect(await canEncryptSecrets(container, tenantId)).toBe(false)
      expect(kms.createTenantDek).not.toHaveBeenCalled()

      const { adapterOptions: stored, encrypted } = await encryptAdapterSecrets(
        container,
        tenantId,
        { serp: { apiKey: 'sk-first' } },
        FIELDS,
      )
      expect(encrypted).toBe(true)
      expect(kms.createTenantDek).toHaveBeenCalledTimes(1)
      expect(isEncryptedPayloadShape((stored.serp as Record<string, unknown>).apiKey)).toBe(true)
      expect(await canEncryptSecrets(container, tenantId)).toBe(true)
    })
  })
})

describe('adapter secret storage key selection', () => {
  const writeKey = generateDek()
  const derivedKey = generateDek()

  const containerWithService = (service: Record<string, unknown>) =>
    ({
      resolve: (name: string) => {
        if (name !== 'tenantEncryptionService') throw new Error(`unexpected resolve: ${name}`)
        return withRequireWriteDek({ isEnabled: () => true, ...service })
      },
    }) as never

  it('provisions a key on the first save for a tenant that has none', async () => {
    let created: string | null = null
    const createDek = jest.fn(async () => {
      created = writeKey
      return { key: writeKey }
    })
    const container = containerWithService({
      getWriteDek: async () => (created ? { key: created } : null),
      getReadDeks: async () => (created ? [{ key: created }] : []),
      createDek,
    })

    const result = await encryptAdapterSecrets(container, 'tenant-1', { serp: { apiKey: 'sk-first' } }, FIELDS)

    expect(createDek).toHaveBeenCalledTimes(1)
    expect(result.encrypted).toBe(true)
    expect(isEncryptedPayloadShape((result.adapterOptions.serp as Record<string, unknown>).apiKey)).toBe(true)
  })

  it('answers the save preview from the write key, not from a read key alone', async () => {
    const createDek = jest.fn(async () => ({ key: writeKey }))
    const withoutWriteKey = containerWithService({
      getWriteDek: async () => null,
      getReadDeks: async () => [{ key: derivedKey }],
      createDek,
    })
    const withWriteKey = containerWithService({
      getWriteDek: async () => ({ key: writeKey }),
      getReadDeks: async () => [{ key: writeKey }, { key: derivedKey }],
      createDek,
    })

    await expect(canEncryptSecrets(withoutWriteKey, 'tenant-1')).resolves.toBe(false)
    await expect(canEncryptSecrets(withWriteKey, 'tenant-1')).resolves.toBe(true)
    expect(createDek).not.toHaveBeenCalled()
  })

  it.each([
    ['getDek', (key: string | null) => ({ getDek: async () => (key ? { key } : null) })],
    ['getWriteDek', (key: string | null) => ({ getWriteDek: async () => (key ? { key } : null) })],
  ])('seals with a %s-only replacement that has no requireWriteDek (D42)', async (_name, accessor) => {
    const container = {
      resolve: () => ({ isEnabled: () => true, getReadDeks: async () => [{ key: writeKey }], ...accessor(writeKey) }),
    } as never

    const result = await encryptAdapterSecrets(container, 'tenant-1', { serp: { apiKey: 'sk-plain' } }, FIELDS)

    expect(result.encrypted).toBe(true)
    expect(isEncryptedPayloadShape((result.adapterOptions.serp as Record<string, unknown>).apiKey)).toBe(true)
    await expect(canEncryptSecrets(container, 'tenant-1')).resolves.toBe(true)
  })

  it('refuses under reject and stores as is under plaintext when a replacement without requireWriteDek has no key (D42)', async () => {
    const createDek = jest.fn(async () => null)
    const container = {
      resolve: () => ({ isEnabled: () => true, getDek: async () => null, getReadDeks: async () => [], createDek }),
    } as never

    await expect(
      encryptAdapterSecrets(container, 'tenant-1', { serp: { apiKey: 'sk-plain' } }, FIELDS),
    ).rejects.toMatchObject({ status: 503 })
    expect(createDek).toHaveBeenCalledTimes(1)
    await expect(canEncryptSecrets(container, 'tenant-1')).resolves.toBe(false)

    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    try {
      const result = await encryptAdapterSecrets(container, 'tenant-1', { serp: { apiKey: 'sk-plain' } }, FIELDS)
      expect(result.encrypted).toBe(false)
      expect((result.adapterOptions.serp as Record<string, unknown>).apiKey).toBe('sk-plain')
    } finally {
      delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    }
  })

  it('saves with a cached key while the service reports unhealthy (plaintext policy too)', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    try {
      const container = containerWithService({
        isEnabled: () => false,
        getWriteDek: async () => ({ key: writeKey }),
        getReadDeks: async () => [{ key: writeKey }],
      })
      const result = await encryptAdapterSecrets(container, 'tenant-1', { serp: { apiKey: 'sk-cached' } }, FIELDS)
      expect(result.encrypted).toBe(true)
      expect(isEncryptedPayloadShape((result.adapterOptions.serp as Record<string, unknown>).apiKey)).toBe(true)
    } finally {
      delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    }
  })
})

describe('describeSecretsWithoutKey', () => {
  const ENV_KEYS = ['TENANT_DATA_ENCRYPTION', 'OM_ENCRYPTION_UNAVAILABLE_POLICY', 'OM_KMS_DRIVER'] as const
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('answers refused under the default reject policy', () => {
    expect(describeSecretsWithoutKey()).toBe('refused')
  })

  it('answers plaintext under the plaintext policy', () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    expect(describeSecretsWithoutKey()).toBe('plaintext')
  })

  it('answers plaintext when tenant data encryption is switched off', () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    expect(describeSecretsWithoutKey()).toBe('plaintext')
  })

  it('answers refused when a KMS driver is selected, whatever the policy', () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    process.env.OM_KMS_DRIVER = 'vault'
    expect(describeSecretsWithoutKey()).toBe('refused')
  })
})
