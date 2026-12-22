import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { DecryptStatus, TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { decryptIndexDocForTokens } from '../lib/decrypt-for-tokens'
import { resolveCiphertextGuard } from '../lib/search-tokens'

const originalEnv = { ...process.env }
const scope = { tenantId: 'tenant-a', organizationId: 'org-a' }

function serviceThrowing(error: Error): TenantDataEncryptionService {
  return {
    isEnabled: () => true,
    getReadDeks: async () => [],
    decryptEntityPayload: async () => {
      throw error
    },
  } as unknown as TenantDataEncryptionService
}

beforeEach(() => {
  process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes' }
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('decryptIndexDocForTokens (D37)', () => {
  it('keeps the record, marks the key unavailable so no tokens are indexed, and reports the error', async () => {
    const reported: unknown[] = []
    const dispose = registerTelemetryErrorReporter((error) => {
      reported.push(error)
    })
    try {
      const unavailable = new EncryptionUnavailableError({ cause: new Error('driver down') })
      const doc = { title: 'enc:v1:title', 'cf:secret': 'enc:v1:secret' }
      const status: DecryptStatus = {}

      const result = await decryptIndexDocForTokens('example:todo', doc, scope, serviceThrowing(unavailable), new Map(), status)

      expect(result).toBe(doc)
      expect(status.readKeyAvailable).toBe(false)
      expect(resolveCiphertextGuard(serviceThrowing(unavailable), status)).toBe(true)
      expect(reported).toEqual([unavailable])
    } finally {
      dispose()
    }
  })

  it('rethrows any other decrypt failure', async () => {
    const failure = new Error('unexpected payload')
    const status: DecryptStatus = {}

    await expect(
      decryptIndexDocForTokens('example:todo', { title: 'x' }, scope, serviceThrowing(failure), new Map(), status),
    ).rejects.toBe(failure)
    expect(status.readKeyAvailable).toBeUndefined()
  })
})
