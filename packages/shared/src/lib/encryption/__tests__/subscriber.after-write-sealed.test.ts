import { ReferenceKind } from '@mikro-orm/core'
import { TenantEncryptionSubscriber } from '../subscriber'
import { registerEntityIds } from '../entityIds'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import { areSealedReadsKept, type TenantDataEncryptionService } from '../tenantDataEncryptionService'

const USER_META = { className: 'User', tableName: 'users', properties: {} } as never
const SESSION_META = {
  className: 'Session',
  tableName: 'sessions',
  properties: { user: { name: 'user', kind: ReferenceKind.MANY_TO_ONE } },
} as never

function serviceFailingClosedOutsideKeptScope(): TenantDataEncryptionService {
  return {
    isEnabled: () => true,
    async decryptEntityPayload() {
      if (!areSealedReadsKept()) throw new EncryptionUnavailableError({ retryAfterSeconds: 30 })
      return {}
    },
  } as unknown as TenantDataEncryptionService
}

function sessionWithSealedUser() {
  const user = { id: 'user-1', tenantId: 't1', email: 'sealed', __meta: USER_META }
  return { id: 'session-1', tenantId: 't1', user, __meta: SESSION_META }
}

const em = { getMetadata: () => undefined, getComparator: () => undefined }

describe('TenantEncryptionSubscriber after a write, with a related value sealed by an unavailable key (D51)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    delete process.env.TENANT_DATA_ENCRYPTION
    registerEntityIds({ test: { session: 'test:session', user: 'test:user' } })
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it.each(['afterCreate', 'afterUpdate', 'afterUpsert'] as const)('%s keeps the sealed value instead of failing the written row', async (hook) => {
    const subscriber = new TenantEncryptionSubscriber(serviceFailingClosedOutsideKeptScope())
    const session = sessionWithSealedUser()

    await expect(subscriber[hook]({ entity: session, meta: SESSION_META, em } as never)).resolves.toBeUndefined()
    expect(session.user.email).toBe('sealed')
  })

  it('onLoad still fails closed for the same graph', async () => {
    const subscriber = new TenantEncryptionSubscriber(serviceFailingClosedOutsideKeptScope())

    await expect(subscriber.onLoad({ entity: sessionWithSealedUser(), meta: SESSION_META, em } as never))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
  })
})
