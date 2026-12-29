/** @jest-environment node */

const createRequestContainer = jest.fn()
const enforcePublicRateLimit = jest.fn<Promise<null>, unknown[]>(async () => null)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('../api/public/rate-limit', () => ({
  buildPublicRateLimitKey: (namespace: string, ...identifiers: string[]) =>
    `${namespace}:${identifiers.join(':')}`,
  enforcePublicRateLimit: (...args: unknown[]) => enforcePublicRateLimit(...args),
}))

import { serializeFormContext } from '../api/runtime-helpers'
import { GET as getPublicDistribution } from '../api/public/distributions/[slug]/route'
import { GET as getPublicInvitation } from '../api/public/invitations/[token]/route'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { defaultFieldTypeRegistry } from '../schema/field-type-registry'
import type { Form, FormDistribution, FormInvitation, FormVersion } from '../data/entities'

const STAFF_LABEL = 'Internal Office Triage Score'
const STAFF_HELP = 'Never share this internal underwriting rubric externally.'

function buildSchema(options: { defaultActorRole?: string | null; roles?: string[] } = {}): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    type: 'object',
    'x-om-roles': options.roles ?? ['admin', 'participant'],
    'x-om-sections': [
      { key: 'public_section', title: { en: 'Participant info' }, fieldKeys: ['full_name', 'office_note'] },
      { key: 'staff_only_section', title: { en: 'Internal Review' }, fieldKeys: ['office_note'] },
    ],
    properties: {
      full_name: {
        type: 'string',
        minLength: 1,
        'x-om-type': 'text',
        'x-om-label': { en: 'Full name' },
        'x-om-editable-by': ['participant'],
        'x-om-visible-to': ['admin', 'participant'],
      },
      office_note: {
        type: 'string',
        description: STAFF_HELP,
        'x-om-type': 'textarea',
        'x-om-label': { en: STAFF_LABEL },
        'x-om-editable-by': ['admin'],
        'x-om-visible-to': ['admin'],
      },
    },
    required: ['full_name', 'office_note'],
  }
  if (options.defaultActorRole !== null) {
    schema['x-om-default-actor-role'] = options.defaultActorRole ?? 'participant'
  }
  return schema
}

function buildContextFixture(options: { defaultActorRole?: string | null; roles?: string[] } = {}) {
  const compiler = new FormVersionCompiler(defaultFieldTypeRegistry)
  const schema = buildSchema(options)
  const uiSchema: Record<string, unknown> = {
    full_name: { 'ui:widget': 'text' },
    office_note: { 'ui:widget': 'textarea', 'ui:help': STAFF_HELP },
    'ui:order': ['full_name', 'office_note', '*'],
  }
  const versionId = '22222222-2222-4222-8222-222222222222'
  const compiled = compiler.compile({
    id: versionId,
    updatedAt: new Date('2026-12-28T00:00:00.000Z'),
    schema,
    uiSchema,
  })
  const form = {
    id: '11111111-1111-4111-8111-111111111111',
    key: 'intake_form',
    name: 'Intake Form',
    defaultLocale: 'en',
    supportedLocales: ['en'],
  } as Form
  const formVersion = {
    id: versionId,
    roles: options.roles ?? ['admin', 'participant'],
    schema,
    uiSchema,
  } as unknown as FormVersion
  const distribution = {
    id: '33333333-3333-4333-8333-333333333333',
    requireCustomerAuth: false,
    defaultLocale: 'en',
    redirectUrl: null,
    settings: null,
  } as unknown as FormDistribution
  return { form, formVersion, compiled, distribution }
}

describe('forms public form context role slicing (#14633)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    enforcePublicRateLimit.mockResolvedValue(null)
  })

  it('strips staff-only fields from schema, ui_schema, sections, required, and fieldIndex for default participant role', () => {
    const fixture = buildContextFixture()
    const payload = serializeFormContext(fixture)

    const schemaProps = payload.schema.properties as Record<string, unknown>
    expect(Object.keys(schemaProps)).toEqual(['full_name'])
    expect(schemaProps).not.toHaveProperty('office_note')
    expect(payload.schema.required).toEqual(['full_name'])
    expect(payload.schema['x-om-sections']).toEqual([
      { key: 'public_section', title: { en: 'Participant info' }, fieldKeys: ['full_name'] },
    ])
    expect(payload.ui_schema).not.toHaveProperty('office_note')
    expect(payload.ui_schema['ui:order']).toEqual(['full_name', '*'])
    expect(Object.keys(payload.fieldIndex)).toEqual(['full_name'])
    expect(payload.fieldIndex).not.toHaveProperty('office_note')

    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain('office_note')
    expect(serialized).not.toContain(STAFF_LABEL)
    expect(serialized).not.toContain(STAFF_HELP)
  })

  it('includes staff-only fields when the explicit invitation role is permitted to see them', () => {
    const fixture = buildContextFixture()
    const payload = serializeFormContext({ ...fixture, role: 'admin' })

    expect(Object.keys(payload.schema.properties as Record<string, unknown>)).toEqual([
      'full_name',
      'office_note',
    ])
    expect(payload.ui_schema).toHaveProperty('office_note')
    expect(Object.keys(payload.fieldIndex)).toEqual(['full_name', 'office_note'])
  })

  it('falls back to the first declared role when x-om-default-actor-role is absent', () => {
    const fixture = buildContextFixture({ defaultActorRole: null, roles: ['participant', 'admin'] })
    const payload = serializeFormContext(fixture)

    expect(Object.keys(payload.schema.properties as Record<string, unknown>)).toEqual(['full_name'])
    expect(Object.keys(payload.fieldIndex)).toEqual(['full_name'])
    expect(JSON.stringify(payload)).not.toContain(STAFF_LABEL)
  })

  it('fails closed with empty fields when no role is declared or the role sees no fields', () => {
    const fixture = buildContextFixture()
    const unknownRolePayload = serializeFormContext({ ...fixture, role: 'observer' })
    expect(unknownRolePayload.schema.properties).toEqual({})
    expect(unknownRolePayload.fieldIndex).toEqual({})
    expect(JSON.stringify(unknownRolePayload)).not.toContain(STAFF_LABEL)

    const noRoleFixture = buildContextFixture({ defaultActorRole: null, roles: ['participant', 'admin'] })
    noRoleFixture.formVersion.roles = []
    delete noRoleFixture.formVersion.schema['x-om-roles']
    const noRolePayload = serializeFormContext(noRoleFixture)
    expect(noRolePayload.schema.properties).toEqual({})
    expect(noRolePayload.fieldIndex).toEqual({})
  })

  it('slices public distribution and invitation routes by resolved role', async () => {
    const fixture = buildContextFixture()
    const participantInvitation = {
      id: '44444444-4444-4444-8444-444444444444',
      status: 'opened',
      locale: 'en',
      role: null,
    } as unknown as FormInvitation
    const adminInvitation = {
      id: '55555555-5555-4555-8555-555555555555',
      status: 'opened',
      locale: 'en',
      role: 'admin',
    } as unknown as FormInvitation

    const resolveBySlug = jest.fn(async () => ({ distribution: fixture.distribution }))
    const resolveByToken = jest.fn(async (token: string) => ({
      distribution: fixture.distribution,
      invitation: token === 'admin-tok' ? adminInvitation : participantInvitation,
    }))
    const getFormContext = jest.fn(async () => ({
      form: fixture.form,
      formVersion: fixture.formVersion,
      compiled: fixture.compiled,
    }))

    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'formsDistributionService') {
          return { resolveBySlug, resolveByToken, getFormContext }
        }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    })

    const distRes = await getPublicDistribution(
      new Request('http://test/api/forms/public/distributions/open-slug') as never,
      { params: { slug: 'open-slug' } },
    )
    expect(distRes.status).toBe(200)
    const distBody = await distRes.json()
    expect(Object.keys(distBody.schema.properties)).toEqual(['full_name'])
    expect(Object.keys(distBody.fieldIndex)).toEqual(['full_name'])
    expect(JSON.stringify(distBody)).not.toContain(STAFF_LABEL)

    const participantInvRes = await getPublicInvitation(
      new Request('http://test/api/forms/public/invitations/part-tok') as never,
      { params: { token: 'part-tok' } },
    )
    expect(participantInvRes.status).toBe(200)
    const participantInvBody = await participantInvRes.json()
    expect(Object.keys(participantInvBody.schema.properties)).toEqual(['full_name'])
    expect(Object.keys(participantInvBody.fieldIndex)).toEqual(['full_name'])
    expect(JSON.stringify(participantInvBody)).not.toContain(STAFF_LABEL)

    const adminInvRes = await getPublicInvitation(
      new Request('http://test/api/forms/public/invitations/admin-tok') as never,
      { params: { token: 'admin-tok' } },
    )
    expect(adminInvRes.status).toBe(200)
    const adminInvBody = await adminInvRes.json()
    expect(Object.keys(adminInvBody.schema.properties)).toEqual(['full_name', 'office_note'])
    expect(Object.keys(adminInvBody.fieldIndex)).toEqual(['full_name', 'office_note'])
  })
})
