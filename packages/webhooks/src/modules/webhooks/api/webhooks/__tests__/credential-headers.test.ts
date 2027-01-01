/** @jest-environment node */

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { zodToJsonSchema } from '@open-mercato/shared/lib/openapi'
import { webhookCreateSchema, webhookUpdateSchema, type WebhookCreateInput } from '../../../data/validators'

type ApplyToEntity = (entity: Record<string, unknown>, input: Record<string, unknown>, ctx: unknown) => Promise<void> | void
type CreateResponse = (entity: Record<string, unknown>) => unknown
type CreateHooks = {
  beforeCreate: (input: WebhookCreateInput, ctx: unknown) => Promise<WebhookCreateInput>
  afterCreate: (entity: Record<string, unknown>, ctx: unknown) => Promise<void>
}

const captured: {
  applyToEntity?: ApplyToEntity
  createResponse?: CreateResponse
  hooks?: CreateHooks
} = {}

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((options: {
    update: { applyToEntity: ApplyToEntity }
    create: { response: CreateResponse }
    hooks: CreateHooks
  }) => {
    captured.applyToEntity = options.update.applyToEntity
    captured.createResponse = options.create.response
    captured.hooks = options.hooks
    return { metadata: {}, GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? '' })),
}))

import '../route'

const REDACTED = '••••••••'

let grantedFeatures: string[] = []
const userHasAllFeatures = jest.fn(async (_sub: string, required: string[]) =>
  required.every((feature) => grantedFeatures.includes(feature)),
)
const ctx = {
  auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
  container: { resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures } : null) },
}

function makeEntity() {
  return {
    id: 'webhook-1',
    name: 'Hook',
    url: 'https://example.com/hook',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    customHeaders: { Authorization: 'Bearer stored', 'x-source': 'qa' } as Record<string, string> | null,
  }
}

async function applyExpectingError(entity: Record<string, unknown>, input: Record<string, unknown>) {
  try {
    await captured.applyToEntity?.(entity, input, ctx)
  } catch (error) {
    return error
  }
  throw new Error('[internal] expected applyToEntity to throw')
}

describe('PUT /api/webhooks credential header handling (issue #7237)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    grantedFeatures = ['webhooks.view', 'webhooks.manage']
  })

  it('keeps the optional URL schema compatible for API clients', () => {
    const schema = zodToJsonSchema(webhookUpdateSchema)

    expect(schema).toMatchObject({ properties: { url: { type: 'string', format: 'uri' } } })
    expect(schema?.required ?? []).not.toContain('url')
  })

  it('keeps the stored value when the redaction marker is echoed', async () => {
    const entity = makeEntity()

    const input = webhookUpdateSchema.parse({
      name: 'Renamed',
      url: 'about:blank',
      customHeaders: { Authorization: REDACTED, 'x-source': 'erp' },
    })
    await captured.applyToEntity?.(entity, input, ctx)

    expect(entity.url).toBe(makeEntity().url)
    expect(entity.customHeaders).toEqual({ Authorization: 'Bearer stored', 'x-source': 'erp' })
    expect(entity.name).toBe('Renamed')
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['webhooks.secrets'], { tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('throws a 400 and changes nothing for a marker without a stored value', async () => {
    const entity = makeEntity()

    const error = await applyExpectingError(entity, { name: 'Renamed', customHeaders: { 'x-token': REDACTED } })

    expect(isCrudHttpError(error) && error.status).toBe(400)
    expect(entity).toEqual(makeEntity())
  })

  it('throws a 400 when stored credentials would follow a new host for a caller without webhooks.secrets', async () => {
    const entity = makeEntity()

    const error = await applyExpectingError(entity, { url: 'https://attacker.example.net/collect' })

    expect(isCrudHttpError(error) && error.status).toBe(400)
    expect(entity).toEqual(makeEntity())
  })

  it('lets a webhooks.secrets holder move stored credentials to a new host', async () => {
    grantedFeatures = ['webhooks.view', 'webhooks.manage', 'webhooks.secrets']
    const entity = makeEntity()

    await captured.applyToEntity?.(entity, { url: 'https://other.example.net/hook' }, ctx)

    expect(entity.url).toBe('https://other.example.net/hook')
    expect(entity.customHeaders).toEqual(makeEntity().customHeaders)
  })
})

describe('POST /api/webhooks destination visibility', () => {
  it.each([false, true])('returns the destination according to scoped secret access (%s)', async (allowed) => {
    grantedFeatures = allowed ? ['webhooks.manage', 'webhooks.secrets'] : ['webhooks.manage']
    userHasAllFeatures.mockClear()
    const entity = { ...makeEntity(), organizationId: 'org-2' }
    const input = webhookCreateSchema.parse({
      name: entity.name,
      url: entity.url,
      subscribedEvents: ['customers.person.created'],
    })
    const createCtx = {
      ...ctx,
      selectedOrganizationId: entity.organizationId,
      organizationIds: [entity.organizationId],
      organizationScope: {
        tenantId: entity.tenantId,
        selectedId: entity.organizationId,
        filterIds: [entity.organizationId],
        allowedIds: [entity.organizationId],
      },
    }

    await captured.hooks?.beforeCreate(input, createCtx)
    await captured.hooks?.afterCreate(entity, createCtx)

    expect(captured.createResponse?.(entity)).toMatchObject({
      url: allowed ? entity.url : 'about:blank',
      secret: expect.stringMatching(/^whsec_/),
    })
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['webhooks.secrets'], {
      tenantId: entity.tenantId,
      organizationId: entity.organizationId,
    })
    expect(entity.url).toBe(input.url)
  })

  it('does not accept the redaction value as a new destination', () => {
    expect(webhookCreateSchema.safeParse({
      name: 'Webhook',
      url: 'about:blank',
      subscribedEvents: ['customers.person.created'],
    }).success).toBe(false)
  })
})
