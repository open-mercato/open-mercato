import fs from 'node:fs'
import path from 'node:path'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { translateEudrCrudError } from '../../components/crudErrorI18n'

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  loadCustomFieldSnapshot: jest.fn(async () => ({})),
  buildCustomFieldResetMap: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async () => [],
  findOneWithDecryption: (
    em: { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.findOne(entity, where, options),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => `translated:${key}` }),
}))

import '../statements'
import '../product-mappings'

const RECORD_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333'
const LOCALES = ['en', 'de', 'es', 'ko', 'pl']

type Scenario = 'update-missing' | 'update-lock-missing' | 'delete-missing'

function harness(resource: string, scenario: Scenario) {
  const record = {
    id: RECORD_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    deletedAt: null,
  }
  const em = {
    fork: jest.fn(),
    transactional: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(em)),
    findOne: jest.fn(async (_entity?: unknown, _where?: unknown, options?: { lockMode?: unknown }) => {
      if (scenario === 'update-lock-missing') return options?.lockMode ? null : record
      return null
    }),
    flush: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  const ctx = {
    container: { resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`[internal] Unexpected dependency ${name}`)
    } },
    auth: { sub: RECORD_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
  } as unknown as CommandRuntimeContext
  const action = scenario === 'delete-missing' ? 'delete' : 'update'
  const command = commandRegistry.get(`eudr.${resource}.${action}`) as CommandHandler
  const input = action === 'delete' ? { id: RECORD_ID } : { id: RECORD_ID, notes: 'My edit' }
  return { em, ctx, command, input }
}

function readLocale(locale: string): Record<string, string> {
  const file = path.join(__dirname, '..', '..', 'i18n', `${locale}.json`)
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>
}

describe.each([
  ['statements', 'eudr.errors.statementNotFound'],
  ['product_mappings', 'eudr.errors.productMappingNotFound'],
])('EUDR %s not-found errors', (resource, errorKey) => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each<Scenario>(['update-missing', 'update-lock-missing', 'delete-missing'])(
    'rejects %s with a translatable 404 key',
    async (scenario) => {
      const { em, ctx, command, input } = harness(resource, scenario)
      const error = await Promise.resolve()
        .then(() => command.execute(input, ctx))
        .catch((caught: unknown) => caught)

      expect(isCrudHttpError(error)).toBe(true)
      if (isCrudHttpError(error)) {
        expect(error.status).toBe(404)
        expect(error.body).toEqual({ error: errorKey })
      }
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it.each(LOCALES)('ships a %s translation that the client error bridge applies', (locale) => {
    const messages = readLocale(locale)
    expect(typeof messages[errorKey]).toBe('string')
    expect(messages[errorKey]).not.toBe('')

    const translate = (key: string) => messages[key] ?? key
    const rejection = Object.assign(new Error(errorKey), { status: 404, error: errorKey })
    const translated = translateEudrCrudError(rejection, translate)

    expect(translated).toBeInstanceOf(Error)
    expect((translated as Error).message).toBe(messages[errorKey])
  })
})
