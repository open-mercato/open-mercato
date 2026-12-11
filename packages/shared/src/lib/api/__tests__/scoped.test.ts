import { z } from 'zod'
import { notFound } from '../../crud/errors'
import { parseScopedCommandInput, withScopedPayload, type ScopedContext } from '../scoped'
import { IGNORED_FIELDS } from '../../crud/write-payload'
import { withDecimalCaps, withExactAmounts } from '../../decimal'

const translate = (_key: string, fallback?: string) => fallback ?? _key

const tenantId = 'tenant-1'
const selectedOrganizationId = 'org-1'
const otherOrganizationId = 'org-2'

function scopedContext(allowedIds: string[] | null): ScopedContext {
  return {
    auth: { sub: 'actor-1', tenantId, orgId: selectedOrganizationId },
    container: {} as ScopedContext['container'],
    organizationScope: { tenantId, selectedId: selectedOrganizationId, allowedIds, filterIds: [selectedOrganizationId] },
    selectedOrganizationId,
    organizationIds: [selectedOrganizationId],
  }
}

describe('scoped payload organization authorization', () => {
  const payload = { organizationId: otherOrganizationId }
  const forbidden = expect.objectContaining({ status: 403 })

  it('uses the authorized organization set for explicit targets', () => {
    const ctx = scopedContext([selectedOrganizationId, otherOrganizationId])

    expect(withScopedPayload(payload, ctx, translate)).toEqual({ tenantId, ...payload })
    expect(withScopedPayload({}, ctx, translate)).toEqual({ tenantId, organizationId: selectedOrganizationId })
  })

  it('enforces the organization grant before parsing command input', () => {
    const ctx = scopedContext([selectedOrganizationId])
    const schema = z.object({ organizationId: z.string() })

    expect(() => parseScopedCommandInput(schema, payload, ctx, translate)).toThrow(forbidden)
  })

  it('preserves a record route’s not-found response for a denied organization only', () => {
    const ctx = scopedContext([selectedOrganizationId])
    const options = { organizationForbiddenError: () => notFound('Record not found') }

    expect(() => withScopedPayload(payload, ctx, translate, options)).toThrow(expect.objectContaining({
      status: 404,
      body: { error: 'Record not found' },
    }))
    expect(() => withScopedPayload({ ...payload, tenantId: 'other-tenant' }, ctx, translate, options)).toThrow(forbidden)
  })

  it('honors a resolved unrestricted grant and an explicit superadmin', () => {
    expect(withScopedPayload(payload, scopedContext(null), translate)).toEqual({ tenantId, ...payload })
    const superadmin = scopedContext([])
    if (superadmin.auth) superadmin.auth.isSuperAdmin = true
    expect(withScopedPayload(payload, superadmin, translate)).toEqual({ tenantId, ...payload })
  })

  it('rejects explicitly empty and tenantless resolved scopes', () => {
    const ctx = scopedContext([])
    expect(() => withScopedPayload({ organizationId: selectedOrganizationId }, ctx, translate)).toThrow(forbidden)

    const tenantless = { ...ctx, organizationScope: { allowedIds: null, tenantId: null, selectedId: null, filterIds: null } }
    expect(() => withScopedPayload(payload, tenantless, translate)).toThrow(forbidden)
  })

  it('allows omitted organization for tenant-only payloads and still checks a supplied target', () => {
    const ctx = { ...scopedContext([]), auth: { sub: 'actor-1', tenantId, orgId: null }, selectedOrganizationId: null }
    const options = { requireOrganization: false }

    expect(withScopedPayload({}, ctx, translate, options)).toEqual({ tenantId })
    expect(() => withScopedPayload(payload, ctx, translate, options)).toThrow(forbidden)
  })

  it('fails closed on an HTTP request missing all trusted organization context', () => {
    const ctx = {
      ...scopedContext(null),
      auth: { sub: 'actor-1', tenantId, orgId: null },
      selectedOrganizationId: null,
      organizationScope: null,
      organizationIds: null,
      request: new Request('https://example.test'),
    }

    expect(() => withScopedPayload(payload, ctx, translate)).toThrow(forbidden)
    expect(() => withScopedPayload({}, ctx, translate)).toThrow(expect.objectContaining({ status: 400 }))
  })

  it('preserves the legacy fallback for a trusted scope-null command context', () => {
    const ctx = { ...scopedContext(null), organizationScope: null, systemActor: true }

    expect(withScopedPayload({ organizationId: selectedOrganizationId }, ctx, translate)).toEqual({
      tenantId,
      organizationId: selectedOrganizationId,
    })
    expect(() => withScopedPayload(payload, ctx, translate)).toThrow(forbidden)
  })
})

describe('schema-approved exact amount aliases', () => {
  const ctx = { auth: { tenantId: 'tenant-1', orgId: 'org-1' } } as ScopedContext
  const schema = z.object({ baseRate: withDecimalCaps(z.coerce.number()).default(10) })
  const precise = '1234567890123456.1234'

  it.each([{ base_rate: precise }, { baseRate: precise }, { baseRate: precise, base_rate: precise }])(
    'recovers the approved raw value without changing the parsed payload shape', (raw) => {
      const before = { ...raw }
      const parsed = parseScopedCommandInput(schema, raw, ctx, translate)
      expect(parsed).toEqual({ baseRate: Number(precise) })
      expect(Object.getOwnPropertySymbols(parsed)).toEqual([])
      expect(JSON.stringify(parsed)).toBe(JSON.stringify({ baseRate: Number(precise) }))
      expect(withExactAmounts(parsed, raw, ['baseRate']).baseRateExact).toBe(precise)
      expect(raw).toEqual(before)
    },
  )

  it('preserves the release precedence of an explicit camelCase value', () => {
    const raw = { baseRate: precise, base_rate: '12' }
    const input = parseScopedCommandInput(schema, raw, ctx, translate)
    expect(input.baseRate).toBe(Number(precise))
    expect(withExactAmounts(input, raw, ['baseRate']).baseRateExact).toBe(precise)
  })

  it('does not recover aliases disabled by the caller or unsupported by the schema', () => {
    const raw = { base_rate: '10.000000000000000001' }
    const disabled = parseScopedCommandInput(schema, raw, ctx, translate, { aliasSnakeCaseKeys: false })
    expect(withExactAmounts(disabled, raw, ['baseRate']).baseRateExact).toBe('10')
    const union = z.union([schema, z.object({ name: z.string() })])
    const unsupported = parseScopedCommandInput(union, raw, ctx, translate)
    expect(withExactAmounts(unsupported, raw, ['baseRate']).baseRateExact).toBe('10')
  })

  it('preserves supplied exact siblings and still checks them against the parsed number', () => {
    const raw = { base_rate: Number(precise), baseRateExact: precise }
    const parsed = parseScopedCommandInput(schema, raw, ctx, translate)
    expect(withExactAmounts(parsed, raw, ['baseRate']).baseRateExact).toBe(precise)
    expect(withExactAmounts({ ...parsed, baseRate: 12 }, raw, ['baseRate']).baseRateExact).toBe('12')
  })

  it('retains the normalized source through successive exact field mappings', () => {
    const pair = schema.extend({ grossRate: withDecimalCaps(z.coerce.number()) })
    const raw = { base_rate: precise, gross_rate: precise }
    const parsed = parseScopedCommandInput(pair, raw, ctx, translate)
    const first = withExactAmounts(parsed, raw, ['baseRate'])
    expect(withExactAmounts(first, raw, ['grossRate']).grossRateExact).toBe(precise)
  })
})

describe('parseScopedCommandInput', () => {
  it('preserves custom fields when parsing scoped payloads', () => {
    const schema = z.object({
      tenantId: z.string(),
      organizationId: z.string().optional(),
      name: z.string(),
    })
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
    } as any

    const result = parseScopedCommandInput(
      schema,
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        name: 'Test Product',
        customFields: { foo: 'bar' },
        cf_extra: '123',
      },
      ctx,
      translate
    )

    expect(result).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      name: 'Test Product',
      customFields: { foo: 'bar', extra: '123' },
    })
  })

  it('rejects a payload tenantId that does not match the actor tenant (issue #7877)', () => {
    const schema = z.object({
      tenantId: z.string(),
      organizationId: z.string().optional(),
      name: z.string(),
    })
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
    } as any

    expect(() =>
      parseScopedCommandInput(
        schema,
        { tenantId: 'tenant-evil', organizationId: 'org-1', name: 'Test Product' },
        ctx,
        translate
      )
    ).toThrow()
  })
})

describe('withScopedPayload', () => {
  const { withScopedPayload } = require('../scoped')
  const { CrudHttpError } = require('../../crud/errors')
  const translate = (_key: string, fallback?: string) => fallback ?? _key

  it('throws organization required even when user has global org access', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: null },
      selectedOrganizationId: null,
      organizationScope: { allowedIds: null },
    }
    expect(() => withScopedPayload({}, ctx as any, translate)).toThrow(CrudHttpError)
    try {
      withScopedPayload({}, ctx as any, translate)
    } catch (error: any) {
      expect(error).toBeInstanceOf(CrudHttpError)
      expect(error.status).toBe(400)
      expect(error.body).toEqual({ error: 'Organization context is required.' })
    }
  })

  it('succeeds when user has global org access and provides organizationId in payload', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: null },
      selectedOrganizationId: null,
      organizationScope: { tenantId: 'tenant-1', allowedIds: null },
    }
    const result = withScopedPayload({ organizationId: 'org-1' }, ctx as any, translate)
    expect(result.organizationId).toBe('org-1')
    expect(result.tenantId).toBe('tenant-1')
  })

  it('rejects an authenticated explicit organization when no organization scope can be established', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: null },
      selectedOrganizationId: null,
      organizationScope: null,
    }
    expect(() => withScopedPayload({ organizationId: 'org-2' }, ctx as any, translate)).toThrow(CrudHttpError)
  })

  it('rejects an explicitly requested organization outside a finite scope', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationScope: { tenantId: 'tenant-1', allowedIds: ['org-1'] },
    }
    expect(() => withScopedPayload({ organizationId: 'org-2' }, ctx as any, translate)).toThrow(CrudHttpError)
  })

  it('keeps cross-organization record updates indistinguishable from missing records', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationScope: { tenantId: 'tenant-1', allowedIds: ['org-1'] },
    }

    for (const id of ['existing-record', 'missing-record']) {
      expect(() => withScopedPayload({ id, organizationId: 'org-2' }, ctx, translate, { maskOrganizationDenial: true }))
        .toThrow(expect.objectContaining({ status: 404 }))
    }
    expect(() => withScopedPayload({ id: 'client-supplied', organizationId: 'org-2' }, ctx, translate))
      .toThrow(expect.objectContaining({ status: 403 }))
    expect(withScopedPayload({ id: 'existing-record', organizationId: 'org-1' }, ctx, translate))
      .toMatchObject({ id: 'existing-record', organizationId: 'org-1', tenantId: 'tenant-1' })
  })

  it('succeeds when user has global org access and selectedOrganizationId is set', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: null },
      selectedOrganizationId: 'org-2',
      organizationScope: { allowedIds: null },
    }
    const result = withScopedPayload({}, ctx as any, translate)
    expect(result.organizationId).toBe('org-2')
  })

  it('rejects a non-superadmin payload tenantId that does not match the actor tenant (issue #7877)', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
    }
    expect(() =>
      withScopedPayload({ tenantId: 'tenant-evil' }, ctx as any, translate)
    ).toThrow(CrudHttpError)
    try {
      withScopedPayload({ tenantId: 'tenant-evil' }, ctx as any, translate)
    } catch (error: any) {
      expect(error).toBeInstanceOf(CrudHttpError)
      expect(error.status).toBe(403)
      expect(error.body).toEqual({ error: 'You are not allowed to target this tenant.' })
    }
  })

  it('rejects a non-superadmin payload tenantId when the actor has no tenant of their own', () => {
    const ctx = {
      auth: { tenantId: null, orgId: null },
      selectedOrganizationId: 'org-1',
    }
    expect(() =>
      withScopedPayload({ tenantId: 'tenant-evil', organizationId: 'org-1' }, ctx as any, translate)
    ).toThrow(CrudHttpError)
  })

  it('allows a superadmin to target a different tenantId via the payload', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'org-1', isSuperAdmin: true },
      selectedOrganizationId: 'org-1',
    }
    const result = withScopedPayload(
      { tenantId: 'tenant-other', organizationId: 'org-1' },
      ctx as any,
      translate
    )
    expect(result.tenantId).toBe('tenant-other')
  })

  it('succeeds when the payload tenantId matches the actor tenant explicitly', () => {
    const ctx = {
      auth: { tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
    }
    const result = withScopedPayload({ tenantId: 'tenant-1' }, ctx as any, translate)
    expect(result.tenantId).toBe('tenant-1')
  })
})

// Regression cover for the "accepted, then silently discarded" defect: a PUT that
// answers 200 while dropping part of the body. Each case asserts the field is
// either APPLIED or REPORTED — never swallowed in silence.
describe('parseScopedCommandInput write guard', () => {
  const ctx = {
    auth: { tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: 'org-1',
  } as ScopedContext

  // Mirrors dealUpdateSchema: z.object({id}).merge(dealCreateSchema.partial())
  const dealUpdateLike = z
    .object({ id: z.string() })
    .merge(
      z
        .object({
          tenantId: z.string(),
          organizationId: z.string().optional(),
          status: z.string().optional(),
          closureOutcome: z.enum(['won', 'lost']).optional(),
          lossNotes: z.string().optional(),
        })
        .partial()
    )

  it('applies snake_case keys the read endpoints emit instead of dropping them', () => {
    const result = parseScopedCommandInput(
      dealUpdateLike,
      { id: 'deal-1', status: 'closed', closure_outcome: 'lost', loss_notes: 'undercut on price' },
      ctx,
      translate
    ) as Record<string, unknown>

    expect(result.status).toBe('closed')
    expect(result.closureOutcome).toBe('lost')
    expect(result.lossNotes).toBe('undercut on price')
    expect((result as Record<symbol, unknown>)[IGNORED_FIELDS]).toBeUndefined()
  })

  it('reports a key it cannot write rather than answering a bare ok', () => {
    const result = parseScopedCommandInput(
      dealUpdateLike,
      { id: 'deal-1', status: 'closed', totally_made_up: 'x' },
      ctx,
      translate
    ) as Record<string, unknown>

    expect(result.status).toBe('closed')
    // Carried on a Symbol so it never lands in a command input or an audit snapshot.
    expect(result.ignoredFields).toBeUndefined()
    expect((result as Record<symbol, unknown>)[IGNORED_FIELDS]).toEqual([{ key: 'totally_made_up', reason: 'unknown' }])
  })

  it('rejects an unknown key outright when the caller opts into strictness', () => {
    expect(() =>
      parseScopedCommandInput(
        dealUpdateLike,
        { id: 'deal-1', totally_made_up: 'x' },
        ctx,
        translate,
        { rejectUnknownFields: true }
      )
    ).toThrow(/not writable/i)
  })

  it('rejects a real field that cannot change after creation', () => {
    expect(() =>
      parseScopedCommandInput(
        dealUpdateLike,
        { id: 'deal-1', entityId: 'entity-2' },
        ctx,
        translate,
        { immutableFields: ['entityId'] }
      )
    ).toThrow(/cannot be changed/i)
  })

  it('keeps the canonical field when both spellings arrive with different values', () => {
    const result = parseScopedCommandInput(
      dealUpdateLike,
      { id: 'deal-1', closureOutcome: 'won', closure_outcome: 'lost' },
      ctx,
      translate
    )
    expect(result.closureOutcome).toBe('won')
  })

  it('leaves custom-field keys alone', () => {
    const result = parseScopedCommandInput(
      dealUpdateLike,
      { id: 'deal-1', customFields: { foo: 'bar' }, cf_extra: '123' },
      ctx,
      translate
    ) as Record<string, unknown>

    expect(result.customFields).toEqual({ foo: 'bar', extra: '123' })
    expect((result as Record<symbol, unknown>)[IGNORED_FIELDS]).toBeUndefined()
  })

  it('keeps trusted scope when snake-case scope accompanies writable aliases', () => {
    const result = parseScopedCommandInput(dealUpdateLike, {
      id: 'deal-1', closure_outcome: 'lost', tenant_id: 'foreign-tenant', organization_id: 'foreign-org',
    }, ctx, translate)
    expect(result).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-1', closureOutcome: 'lost' })
  })
})
