import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import { CommandBus, registerCommand, unregisterCommand } from '../../../commands'
import { registerCommandInterceptors } from '../../../commands/command-interceptor-store'
import {
  registerTelemetryErrorReporter,
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '../../../telemetry/runtime'
import type { CrudFormSectionMutationSurfaceFact } from '../../../../modules/form-section-facts'
import { defineCrudFormSectionSink, type CrudFormSectionHostProvider, type CrudFormSectionServerModule, type CrudFormSectionSink } from '../../../../modules/form-sections'
import { loadCustomFieldDefinitionIndex } from '../../custom-fields'
import { isUniqueViolation } from '../../errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '../../optimistic-lock-headers'
import { registerMutationGuards } from '../../mutation-guard-store'
import { bindCompiledCrudFormAlternatives, bindCompiledCrudFormContributions, type CompiledCrudFormCustomField, type CompiledCrudFormFieldRule } from '../compiled-extensions'
import { crudFormSectionHostKey } from '../composition'
import { buildCrudFormSectionSinkEnrichers, readCrudFormSectionSinkSnapshots } from '../extension-sinks'
import { getCrudFormSectionManifest, registerCrudFormSectionManifest } from '../manifest'
import { runCrudFormSectionMutation, type CrudFormSectionMutationFacadeOptions, type CrudFormSectionMutationIdentity } from '../mutation-facade'
import { buildCrudFormSectionPolicyHeaders, crudFormSectionPolicyHeaderNames, parseCrudFormSectionPolicyHeaders } from '../policy-headers'
import { encodeCurrentCrudFormSectionPolicyToken } from '../policy-token'
import type { KmsService } from '../../../encryption/kms'
import { TenantDataEncryptionService } from '../../../encryption/tenantDataEncryptionService'

jest.mock('../../custom-fields', () => ({
  ...jest.requireActual('../../custom-fields'),
  loadCustomFieldDefinitionIndex: jest.fn(),
}))

const dataSchema = z.object({ sku: z.string(), cost: z.number().optional() }).strict()
type Payload = z.infer<typeof dataSchema>
type Result = { id: string }
type FacadeOptions = CrudFormSectionMutationFacadeOptions<Payload, Result>

const scope = { tenantId: 'tenant', organizationId: 'org', allowedOrganizationIds: ['org'] }
const auth = { sub: 'actor', tenantId: 'tenant', orgId: 'org' }
const expectedDate = '2026-11-20T00:00:00.000Z'
const address = { hostId: 'example.product', formVariant: 'showcase', formOperation: 'update' } as const
const host = { hostResourceKind: 'example.product', hostResourceId: 'product-1' }
const expectedMismatch = {
  status: 409,
  body: { error: 'extension_policy_mismatch', code: 'extension_policy_mismatch' },
}
const requiredFeature = 'example.manage'
const delegatedTarget = { kind: 'command', id: 'example.offers.update' } as const
const contributionId = 'example.display'
const authority = jest.fn(async () => host)
const surface: CrudFormSectionMutationSurfaceFact = {
  id: 'example.offer-update',
  kind: 'section-action',
  guardedFacade: { method: 'PATCH', routePattern: '/example/products/[productId]/offers/[offerId]' },
  delegatedTarget,
  requestOperation: 'update',
  hostResourceKind: host.hostResourceKind,
  mutationResourceKind: 'example.offer',
  resourceBindingIds: ['example.offer-product.v1'],
  optimisticLock: 'target-required',
}

function addManifest(
  proof = true,
  selected = surface,
  readLockedRecord?: CrudFormSectionHostProvider['readLockedRecord'],
  sink?: CrudFormSectionSink,
  pairedDelete?: CrudFormSectionMutationSurfaceFact,
  additionalSinks: CrudFormSectionSink[] = [],
  compiledRule?: CompiledCrudFormFieldRule,
  compiledCustomField?: CompiledCrudFormCustomField,
): void {
  if (readLockedRecord) registerMutationGuards([{ moduleId: 'example', guards: [{
    id: 'example.parent-domain', targetEntity: 'example.product', operations: ['update'],
    validate: async () => ({ ok: true }),
    crudFormSectionCapabilities: [{
      ...address, capabilityId: 'example.parent-domain', protocol: 'crud-form-sections/v1',
      roundTripId: 'example.parent-domain@v1', modes: ['merge-server-leaves'],
      payloadPaths: ['sku'], customFieldOwnership: { mode: 'none' },
      mutationSurfaces: [selected], providedDataContractIds: [], allowNoopSubmit: false,
      requiredLeaves: [{
        ...address, schemaId: 'exampleProductUpdate', payloadPath: 'code', coverage: ['preserve-from-record'],
      }],
      extensionSinkSupport: 'none',
    }],
  }] }])
  if (sink) registerMutationGuards([{ moduleId: 'example', guards: [{
    id: 'example.sink-guard', targetEntity: 'example.product', operations: ['update'],
    validate: async () => ({ ok: true }),
    crudFormSectionCapabilities: [{
      ...address, capabilityId: sink.capabilityId, protocol: 'crud-form-sections/v1',
      roundTripId: 'example.display@v1', modes: ['extension-sink'],
      payloadPaths: sink.fact.payloadPaths, customFieldOwnership: { mode: 'none' },
      mutationSurfaces: [selected], providedDataContractIds: [], allowNoopSubmit: false,
      requiredLeaves: [], extensionSinkSupport: sink.fact.atomicity === 'after-commit' ? 'after-commit' : 'host-transaction',
    }],
  }] }])
  const section = { ...address, sectionId: 'notes' }
  const base = {
    ...address,
    id: 'example.baseline',
    orderedSectionIds: ['details'],
    callerIds: ['example.editor'],
    contributionIds: [],
    ownershipFacts: [{ sectionId: 'details', payloadPaths: ['sku'], customFieldOwnership: { mode: 'none' as const } }],
    mutationSurfaceIds: [],
    dependencies: [],
  }
  const modules: CrudFormSectionServerModule[] = [{
    moduleId: 'example',
    sections: {
      hostFacts: [{
        id: 'example.host',
        roundTripId: 'example.host@v1',
        hostResourceKind: host.hostResourceKind,
        alternatives: [{ surface: base }, {
          surface: {
            ...base,
            id: 'example.with-notes',
            orderedSectionIds: ['details', 'notes'],
            contributionIds: [contributionId],
            mutationSurfaceIds: [selected.id, ...(pairedDelete ? [pairedDelete.id] : [])],
            ...(sink && { ownershipFacts: [...base.ownershipFacts, {
              sectionId: 'notes', payloadPaths: sink.fact.payloadPaths, customFieldOwnership: { mode: 'none' },
            }] }),
          },
          mutationSurfaces: [selected, ...(pairedDelete ? [pairedDelete] : [])],
          ...(readLockedRecord && {
            preservedLeafPaths: ['code'],
            requiredLeafLabelKeys: { code: 'example.products.fields.code' },
          }),
          resourceBindings: [{ id: 'example.offer-product.v1', definition: 'offer belongs to selected product' }],
        }],
      }],
      hostProviders: [{
        hostDescriptorId: 'example.host',
        requireFeatures: [requiredFeature],
        authorizeHost: authority,
        readLockedRecord,
        mutationProviders: proof ? [selected, ...(pairedDelete ? [pairedDelete] : [])].map((candidate) => ({
          mutationSurfaceId: candidate.id,
          delegatedTarget: candidate.delegatedTarget,
          finalInput: 'transactional-final-input/v1',
          ...(sink && { extensionSinkSupport: sink.fact.atomicity === 'after-commit' ? 'after-commit' : 'host-transaction' }),
          ...(candidate.optimisticLock === 'none' ? {} : {
            atomicity: 'compare-and-swap' as const,
            contenderCoverage: ['update/update', 'update/delete'] as const,
          }),
        })) : [],
      }],
      contributedOverrides: { 'example.product/showcase/update/notes': { operation: 'add', contributionId } },
      contributionFacts: [{
        id: contributionId,
        roundTripId: 'example.display@v1',
        address: section,
        operation: 'add',
        requiredCapabilities: sink ? [{
          capabilityId: sink.capabilityId, protocol: 'crud-form-sections/v1', modes: ['extension-sink'],
          payloadPaths: sink.fact.payloadPaths, mutationSurfaceIds: [selected.id],
          allowAfterCommitSink: sink.fact.atomicity === 'after-commit',
        }] : [{ capabilityId: 'example.display-policy', protocol: 'crud-form-sections/v1', modes: ['display-only'] }],
      }],
      sinks: [...(sink ? [sink] : []), ...additionalSinks],
      displayPolicies: [{
        ...address,
        capabilityId: 'example.display-policy',
        roundTripId: 'example.display@v1',
        protocol: 'crud-form-sections/v1',
        modes: ['display-only'],
        payloadPaths: [],
        customFieldOwnership: { mode: 'none' },
        mutationSurfaces: [],
        providedDataContractIds: [],
        allowNoopSubmit: false,
        requiredLeaves: [],
        extensionSinkSupport: 'none',
      }],
    },
  }]
  if (compiledRule || compiledCustomField) {
    const entry = modules[0]
    const initial = entry.sections.contributionFacts![0]
    const customFieldOwnership = compiledCustomField ? { mode: 'ids' as const, ids: [compiledCustomField.key],
      definitionSetId: compiledCustomField.definitionSetId } : { mode: 'none' as const }
    const contribution = {
      ...initial,
      id: 'example.compiled-notes', roundTripId: 'example.compiled-notes@v1',
      requiredCapabilities: [{
        capabilityId: 'example.compiled-notes.capability', protocol: 'crud-form-sections/v1' as const,
        modes: ['domain-adapter'] as const, mutationSurfaceIds: [selected.id], payloadPaths: ['sku'], customFieldOwnership,
      }],
    }
    const existing = entry.sections.hostFacts![0].alternatives![1].surface
    const hostFacts = entry.sections.hostFacts!.map((fact) => compiledCustomField ? { ...fact,
      customFieldSeedEntities: { [compiledCustomField.definitionSetId]: compiledCustomField.entityId },
    } : fact)
    const sections = bindCompiledCrudFormContributions({ ...entry.sections, hostFacts, contributionFacts: [], contributedOverrides: {} },
      [{ contribution, fieldRules: compiledRule ? [compiledRule] : undefined,
        stores: compiledCustomField ? [{
          ownerModuleId: 'example', fieldId: 'regionField', payloadPath: `customFields.${compiledCustomField.key}`,
          store: { kind: 'customField', key: compiledCustomField.key }, customField: compiledCustomField,
        }] : undefined }],
      { 'example.product/showcase/update/notes': { operation: 'add', contributionId: contribution.id } },
    )
    registerCrudFormSectionManifest([bindCompiledCrudFormAlternatives({ ...entry, sections }, [{
      hostDescriptorId: 'example.host', proofAlternativeId: existing.id, defaultProviders: [],
      surface: { ...existing, id: 'example.compiled-alternative', contributionIds: [contribution.id],
        ownershipFacts: [{ sectionId: 'notes', payloadPaths: ['sku'], customFieldOwnership }],
      },
    }])])
    return
  }
  registerCrudFormSectionManifest(modules)
}

function identity(targetId?: string, selected = surface): CrudFormSectionMutationIdentity {
  return {
    address,
    host,
    target: { resourceKind: selected.mutationResourceKind, resourceId: targetId },
    resourceBindingIds: selected.resourceBindingIds ?? [],
  }
}

function finalProjection(targetId: string | undefined, payload: Payload, selected = surface) {
  return {
    ...identity(targetId, selected),
    targetOrganizationId: 'org',
    expectedUpdatedAt: targetId ? expectedDate : null,
    payload,
  }
}

function policyHeaders(targetId?: string, selected = surface): Headers {
  const manifest = getCrudFormSectionManifest()
  const policy = manifest.policies.get(crudFormSectionHostKey(address))
  if (!policy) throw new Error('[internal] Fixture must have an accepted policy')
  const fingerprint = manifest.ledger.fingerprint
  const policyToken = encodeCurrentCrudFormSectionPolicyToken({ address, host, policy, fingerprint })
  if (!policyToken) throw new Error('[internal] Fixture assertion must encode')
  return buildCrudFormSectionPolicyHeaders({
    policyToken,
    fingerprint,
    ...host,
    mutationResourceKind: selected.mutationResourceKind,
    mutationResourceId: targetId,
    requestOperation: selected.requestOperation,
    mutationSurfaceId: selected.id,
  }, targetId ? { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: expectedDate }
    : { 'content-type': 'application/json' })
}

function fixture(
  selected = surface,
  targetResourceId: string | null = 'offer-1',
  headers = policyHeaders(targetResourceId ?? undefined, selected),
  body: unknown = { sku: 'VALID' },
) {
  const targetId = targetResourceId ?? undefined
  const events: string[] = []
  let active = false
  const em = {
    isInTransaction: () => active,
    async begin() { active = true; events.push('begin') },
    async commit() { active = false; events.push('commit') },
    async rollback() { active = false; events.push('rollback') },
    async flush() { events.push('flush') },
  }
  const container = createContainer()
  const rbac = {
    userHasAllFeatures: jest.fn(async () => true),
    getGrantedFeatures: jest.fn(async () => ['example.*']),
    userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
  }
  container.register({ em: asValue({ fork: () => em }), rbacService: asValue(rbac) })
  const path = selected.kind === 'parent-submit' || selected.kind === 'parent-delete' ? '/api/example/products/product-1'
    : targetId ? `/api/example/products/product-1/offers/${targetId}` : '/api/example/products/product-1/offers'
  const request = new Request('https://example.invalid' + path, {
    method: selected.guardedFacade.method,
    headers,
    body: JSON.stringify(body),
  })
  const route = jest.fn(async () => ({ ...identity(targetId, selected), targetOrganizationId: 'org' }))
  const existingHook = jest.fn(async () => { events.push('existing-hook') })
  const execute: FacadeOptions['execute'] = jest.fn(async ({ commandContext, payload, expectedUpdatedAt }) => {
    expect(expectedUpdatedAt).toBe(targetId ? expectedDate : null)
    await commandContext.beforeTransactionalWrite(commandContext.transactionalEm, payload)
    events.push('write')
    return { id: targetId ?? 'created-offer' }
  })
  const common = {
    request, auth, scope, container,
    routePattern: selected.guardedFacade.routePattern,
    method: selected.guardedFacade.method,
    requiredFeatures: [requiredFeature],
    mutationSurfaceId: selected.id,
    requestOperation: selected.requestOperation,
    delegatedTarget: selected.delegatedTarget,
    bodySchema: dataSchema,
    maxBodyBytes: 4096,
    authorizeRoute: route,
    validateDomain: jest.fn(),
    projectFinalInput: (payload: unknown) => finalProjection(targetId, payload as Payload, selected),
    beforeTransactionalWrite: existingHook,
    execute,
  }
  const options: FacadeOptions = selected.requestOperation === 'create'
    ? { ...common, operation: 'create', resolveCommittedResourceId: ({ id }) => id }
    : { ...common, operation: 'update' }
  return { options, request, container, route, events, rbac, execute, em }
}

beforeEach(() => {
  authority.mockReset().mockResolvedValue(host)
  jest.mocked(loadCustomFieldDefinitionIndex).mockReset()
  registerMutationGuards([])
  addManifest()
})

afterEach(() => {
  unregisterCommand(delegatedTarget.id)
  unregisterCommand('example.offers.create')
  registerCommandInterceptors([])
  registerMutationGuards([])
  registerCrudFormSectionManifest([])
})

describe('CrudForm section policy headers', () => {
  it('keeps ordinary headers and rejects custom-header collisions and duplicate wire values', () => {
    const headers = policyHeaders('offer-1')
    const parsed = parseCrudFormSectionPolicyHeaders(headers)
    expect(parsed).toMatchObject({ hostResourceId: 'product-1', mutationResourceId: 'offer-1' })
    if (!parsed) throw new Error('[internal] Expected fixture headers')
    expect(buildCrudFormSectionPolicyHeaders(parsed, { 'x-sudo-token': 'test' }).get('x-sudo-token')).toBe('test')
    expect(() => buildCrudFormSectionPolicyHeaders(parsed, { [crudFormSectionPolicyHeaderNames.policyToken.toUpperCase()]: 'test' }))
      .toThrow('collides')
    headers.append(crudFormSectionPolicyHeaderNames.mutationResourceId, 'offer-1')
    expect(parseCrudFormSectionPolicyHeaders(headers)).toBeNull()
    expect(() => buildCrudFormSectionPolicyHeaders({ ...parsed, mutationResourceId: 'offer,1' })).toThrow()
  })
})

describe('CrudForm section guarded mutation', () => {
  it('checks authentication, features and scoped targets before examining policy facts', async () => {
    const setup = fixture(surface, 'offer-1', new Headers())
    await expect(runCrudFormSectionMutation({ ...setup.options, auth: null })).rejects.toMatchObject({ status: 401 })
    setup.rbac.userHasAllFeatures.mockResolvedValueOnce(false)
    await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject({ status: 403 })
    expect(setup.route).not.toHaveBeenCalled()
    await expect(runCrudFormSectionMutation({ ...setup.options, authorizeRoute: async () => null }))
      .rejects.toMatchObject({ status: 404 })
    expect(authority).not.toHaveBeenCalled()
    await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject(expectedMismatch)
    expect(authority).toHaveBeenCalledTimes(1)
    expect(setup.execute).not.toHaveBeenCalled()
  })

  it('binds feature checks and guard callbacks to the resolved target organization', async () => {
    const setup = fixture()
    const guard = jest.fn(async () => ({ ok: true, shouldRunAfterSuccess: true }))
    const afterSuccess = jest.fn(async () => {})
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.scope-guard', targetEntity: 'example.offer', operations: ['update'], validate: guard, afterSuccess,
    }] }])
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      scope: { ...scope, organizationId: 'selected', allowedOrganizationIds: ['selected', 'org'] },
    })).resolves.toEqual({ id: 'offer-1' })
    expect(setup.rbac.userHasAllFeatures).toHaveBeenLastCalledWith('actor', [requiredFeature],
      expect.objectContaining({ organizationId: 'org' }))
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org' }))
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org' }))
  })

  it('rejects a target organization outside the authorized set before checking headers', async () => {
    const setup = fixture(surface, 'offer-1', new Headers())
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      authorizeRoute: async () => ({ ...identity('offer-1'), targetOrganizationId: 'outside' }),
    })).rejects.toMatchObject({ status: 404 })
    expect(authority).not.toHaveBeenCalled()
  })

  it('requires an atomic provider proof for a versioned mutation during manifest publication', async () => {
    addManifest(false)
    const manifest = getCrudFormSectionManifest()
    expect(manifest.ledger.hosts).toEqual([address])
    expect(manifest.policies.size).toBe(0)
    expect(manifest.providers.has(crudFormSectionHostKey(address))).toBe(true)
  })

  it('accepts a currently valid reconstructed token and completes callbacks after commit', async () => {
    const setup = fixture()
    const afterSuccess = jest.fn(async () => { setup.events.push('after-success') })
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.offer-guard', targetEntity: 'example.offer', operations: ['update'], features: [requiredFeature],
      validate: async ({ requestHeaders }) => {
        requestHeaders.set(OPTIMISTIC_LOCK_HEADER_NAME, '2020-01-01T00:00:00.000Z')
        return { ok: true, modifiedPayload: { sku: 'CHANGED' }, shouldRunAfterSuccess: true }
      },
      afterSuccess,
    }] }])
    const legacyValidate = jest.fn(async () => ({ ok: true }))
    setup.container.register('crudMutationGuardService', asValue({
      validateMutation: legacyValidate, afterMutationSuccess: jest.fn(),
    }))
    await expect(runCrudFormSectionMutation(setup.options)).resolves.toEqual({ id: 'offer-1' })
    expect(legacyValidate).toHaveBeenCalledTimes(1)
    expect(setup.execute).toHaveBeenCalledWith(expect.objectContaining({ payload: { sku: 'CHANGED' } }))
    expect(setup.events).toEqual(['begin', 'existing-hook', 'write', 'flush', 'commit', 'after-success'])
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'offer-1' }))
    expect(afterSuccess.mock.calls[0]).toEqual([expect.objectContaining({
      requestHeaders: expect.any(Headers),
    })])
    expect(setup.request.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(expectedDate)
  })

  it.each([
    ['fingerprint', 'c'.repeat(64)],
    ['requestOperation', 'delete'],
    ['hostResourceId', 'other-product'],
    ['mutationResourceId', 'other-offer'],
    ['mutationSurfaceId', 'different-surface'],
  ] as const)('rejects the wrong %s without domain mutation', async (name, value) => {
    const headers = policyHeaders('offer-1')
    headers.set(crudFormSectionPolicyHeaderNames[name], value)
    const setup = fixture(surface, 'offer-1', headers)
    await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject(expectedMismatch)
    expect(setup.events).toEqual([])
    expect(setup.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['route pattern', { routePattern: '/example/products/[otherId]/offers/[offerId]' }],
    ['delegated target', { delegatedTarget: { kind: 'command' as const, id: 'example.other.update' } }],
    ['binding IDs', { authorizeRoute: async () => ({ ...identity('offer-1'), resourceBindingIds: [], targetOrganizationId: 'org' }) }],
  ] as const)('rejects a mismatched %s from the route configuration', async (_name, override) => {
    const setup = fixture()
    await expect(runCrudFormSectionMutation({ ...setup.options, ...override })).rejects.toMatchObject(expectedMismatch)
    expect(setup.execute).not.toHaveBeenCalled()
  })

  it('requires the bound target version for a versioned provider', async () => {
    const headers = policyHeaders('offer-1')
    headers.delete(OPTIMISTIC_LOCK_HEADER_NAME)
    const setup = fixture(surface, 'offer-1', headers)
    await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject(expectedMismatch)
    expect(setup.execute).not.toHaveBeenCalled()
  })

  it('rolls back before the provider can write a different final resource', async () => {
    const setup = fixture()
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      projectFinalInput: () => finalProjection('other-offer', { sku: 'VALID' }),
    })).rejects.toMatchObject(expectedMismatch)
    expect(setup.events).toEqual(['begin', 'existing-hook', 'rollback'])
  })

  it('normalizes a blocked guard to the declared 422 response', async () => {
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.rejection', targetEntity: 'example.offer', operations: ['update'],
      validate: async () => ({ ok: false, status: 412, body: { fieldErrors: { sku: 'example.errors.sku' } } }),
    }] }])
    const setup = fixture()
    await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject({
      status: 422,
      body: {
        error: 'mutation_guard_rejected', code: 'mutation_guard_rejected',
        details: { fieldErrors: { sku: 'example.errors.sku' } },
      },
    })
    expect(setup.execute).not.toHaveBeenCalled()
  })

  it.each(['legacy', 'registered'] as const)('preserves the %s guard response and emits one optimistic-lock conflict counter', async (guardType) => {
    const points: TelemetryMetricPoint[] = []
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      recordMetric: (point) => {
        points.push(point)
      },
      reportError: () => {},
      shutdown: async () => {},
    })
    try {
      const setup = fixture()
      const lockConflict = {
        error: 'record_modified', code: 'optimistic_lock_conflict',
        currentUpdatedAt: '2026-11-21T00:00:00.000Z', expectedUpdatedAt: expectedDate,
      }
      const body = { ...lockConflict, fieldErrors: { sku: 'example.errors.sku' } }
      const validate = async () => ({ ok: false, status: 409, body })
      if (guardType === 'legacy') {
        setup.container.register('crudMutationGuardService', asValue({
          validateMutation: validate,
          afterMutationSuccess: jest.fn(),
        }))
        await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject({ status: 409, body: lockConflict })
      } else {
        registerMutationGuards([{ moduleId: 'example', guards: [{
          id: 'example.conflict', targetEntity: 'example.offer', operations: ['update'], validate,
        }] }])
        await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject({
          status: 422,
          body: { error: 'mutation_guard_rejected', code: 'mutation_guard_rejected', details: body },
        })
      }
      expect(setup.execute).not.toHaveBeenCalled()
      expect(points).toEqual([
        {
          kind: 'counter',
          name: 'om.crud.conflict',
          value: 1,
          unit: '{conflict}',
          labels: { kind: 'optimistic_lock', path: 'crud', 'resource.kind': 'example.offer' },
        },
      ])
    } finally {
      resetTelemetryRuntime()
    }
  })

  it('normalizes legacy record_lock_conflict to 422 mutation_guard_rejected while emitting one record_lock counter', async () => {
    const points: TelemetryMetricPoint[] = []
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      recordMetric: (point) => {
        points.push(point)
      },
      reportError: () => {},
      shutdown: async () => {},
    })
    try {
      const setup = fixture()
      const recordLockConflict = {
        error: 'Record was modified by another user',
        code: 'record_lock_conflict',
        lock: null,
        conflict: { id: 'conflict-1' },
      }
      setup.container.register('crudMutationGuardService', asValue({
        validateMutation: async () => ({ ok: false, status: 409, body: recordLockConflict }),
        afterMutationSuccess: jest.fn(),
      }))
      await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject({
        status: 422,
        body: {
          error: 'mutation_guard_rejected',
          code: 'mutation_guard_rejected',
          details: recordLockConflict,
        },
      })
      expect(setup.execute).not.toHaveBeenCalled()
      expect(points).toEqual([
        {
          kind: 'counter',
          name: 'om.crud.conflict',
          value: 1,
          unit: '{conflict}',
          labels: { kind: 'record_lock', path: 'crud', 'resource.kind': 'example.offer' },
        },
      ])
    } finally {
      resetTelemetryRuntime()
    }
  })

  it('rejects guard-modified inactive leaves before starting a write', async () => {
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.inactive-cost', targetEntity: 'example.offer', operations: ['update'],
      validate: async () => ({ ok: true, modifiedPayload: { cost: 120 } }),
    }] }])
    const setup = fixture()
    await expect(runCrudFormSectionMutation(setup.options)).rejects.toMatchObject(expectedMismatch)
    expect(setup.execute).not.toHaveBeenCalled()
  })

  it('rolls back when the authoritative final input fails the policy field check', async () => {
    const setup = fixture()
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      validateFields: async (payload) => payload.sku === 'BAD' ? { sku: 'example.errors.sku' } : {},
      projectFinalInput: () => finalProjection('offer-1', { sku: 'BAD' }),
    })).rejects.toMatchObject({
      status: 422,
      body: { code: 'mutation_guard_rejected', details: { fieldErrors: { sku: 'example.errors.sku' } } },
    })
    expect(setup.events).toEqual(['begin', 'existing-hook', 'rollback'])
  })

  it('rolls back if the provider never supplies its final transaction-bound input', async () => {
    const setup = fixture()
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      execute: async () => ({ id: 'offer-1' }),
    })).rejects.toMatchObject(expectedMismatch)
    expect(setup.events).toEqual(['begin', 'rollback'])
  })

  it('supplies the persisted create target to guard callbacks and keeps committed success after callback failure', async () => {
    const create: CrudFormSectionMutationSurfaceFact = {
      ...surface,
      id: 'example.offer-create',
      guardedFacade: { method: 'POST', routePattern: '/example/products/[productId]/offers' },
      delegatedTarget: { kind: 'command', id: 'example.offers.create' },
      requestOperation: 'create',
      optimisticLock: 'none',
    }
    addManifest(true, create)
    const setup = fixture(create, null, policyHeaders(undefined, create))
    const failedAfterSuccess = jest.fn(async () => { throw new Error('[internal] test error') })
    const afterSuccess = jest.fn(async () => { setup.events.push('after-success') })
    registerMutationGuards([{ moduleId: 'example', guards: [failedAfterSuccess, afterSuccess].map((callback, index) => ({
      id: `example.create-${index}`, targetEntity: 'example.offer', operations: ['create'],
      validate: async () => ({ ok: true, shouldRunAfterSuccess: true }),
      afterSuccess: callback,
    })) }])
    const unregister = registerTelemetryErrorReporter(() => { throw new Error('[internal] Test reporter failed') })
    try {
      await expect(runCrudFormSectionMutation(setup.options)).resolves.toEqual({ id: 'created-offer' })
    } finally {
      unregister()
    }
    expect(setup.events).toEqual(['begin', 'existing-hook', 'write', 'flush', 'commit', 'after-success'])
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'created-offer' }))
  })
})

describe('server-required hidden leaves', () => {
  const parent: CrudFormSectionMutationSurfaceFact = {
    ...surface,
    id: 'example.product-update',
    kind: 'parent-submit',
    guardedFacade: { method: 'PATCH', routePattern: '/example/products/[productId]' },
    delegatedTarget: { kind: 'command', id: 'example.products.update' },
    mutationResourceKind: 'example.product',
    resourceBindingIds: [],
  }
  const hiddenFailure = {
    status: 422,
    body: {
      error: 'crud_form_section_hidden_field_invalid',
      code: 'crud_form_section_hidden_field_invalid',
      fieldLabelKey: 'example.products.fields.code',
    },
  }

  it('validates a wire-required value from the scoped locked record before guards execute', async () => {
    const readLockedRecord = jest.fn<ReturnType<NonNullable<CrudFormSectionHostProvider['readLockedRecord']>>,
      Parameters<NonNullable<CrudFormSectionHostProvider['readLockedRecord']>>>(async ({ scope, host, transactionalEm }) => {
        expect(scope.tenantId).toBe('tenant')
        expect(host.hostResourceId).toBe('product-1')
        expect(transactionalEm.isInTransaction()).toBe(true)
        return { code: 'LOCKED' }
      })
    addManifest(true, parent, readLockedRecord)
    const setup = fixture(parent, 'product-1')
    const validateDomain = jest.fn()
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      bodySchema: dataSchema.extend({ code: z.string().min(1) }),
      validateDomain,
    })).resolves.toEqual({ id: 'product-1' })
    expect(readLockedRecord).toHaveBeenCalledTimes(1)
    expect(validateDomain).toHaveBeenCalledWith({ sku: 'VALID', code: 'LOCKED' }, expect.anything())
    expect(setup.execute).toHaveBeenCalledWith(expect.objectContaining({ payload: { sku: 'VALID', code: 'LOCKED' } }))
  })

  it('returns a label-only error for an invalid hidden stored value', async () => {
    addManifest(true, parent, async () => ({ code: 'PRIVATE' }))
    const setup = fixture(parent, 'product-1')
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      bodySchema: dataSchema.extend({ code: z.string().startsWith('PUBLIC-') }),
    })).rejects.toMatchObject(hiddenFailure)
    expect(setup.events).toEqual(['begin', 'rollback'])
    expect(setup.execute).not.toHaveBeenCalled()
  })

  it('returns the same label-only error for an identified uniqueness conflict', async () => {
    addManifest(true, parent, async () => ({ code: 'SECRET' }))
    const setup = fixture(parent, 'product-1')
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      bodySchema: dataSchema.extend({ code: z.string().min(1) }),
      hiddenLeafErrorPath: (error) => isUniqueViolation(error, 'example_products_code_unique') ? 'code' : undefined,
      execute: async ({ commandContext, payload }) => {
        await commandContext.beforeTransactionalWrite(commandContext.transactionalEm, payload)
        throw Object.assign(new Error('[internal] Example duplicate'), { code: '23505', constraint: 'example_products_code_unique' })
      },
    })).rejects.toMatchObject(hiddenFailure)
    expect(setup.events).toEqual(['begin', 'existing-hook', 'rollback'])
  })
})

it('keeps authorized bindings and ownership immutable when a callback tries to change its context', async () => {
  const setup = fixture()
  await expect(runCrudFormSectionMutation({
    ...setup.options,
    projectFinalInput: (_value, context) => {
      expect(Reflect.set(context.route.target, 'resourceId', 'other-offer')).toBe(false)
      expect(Reflect.set(context.policy.surface.ownershipFacts[0].payloadPaths, 1, 'cost')).toBe(false)
      return finalProjection('offer-1', { sku: 'VALID', cost: 120 })
    },
  })).rejects.toMatchObject(expectedMismatch)
  expect(setup.events).toEqual(['begin', 'existing-hook', 'rollback'])
})

type OfferCommandInput = {
  payload: Payload
  targetId?: string
  targetOrganizationId: string | null
  expectedUpdatedAt: string | null
}

function runThroughCommandBus(
  setup: ReturnType<typeof fixture>,
  selected: CrudFormSectionMutationSurfaceFact,
  targetId?: string,
): Pick<FacadeOptions, 'execute' | 'projectFinalInput'> {
  return {
    projectFinalInput(value) {
      const input = value as OfferCommandInput
      return {
        ...identity(input.targetId, selected),
        payload: input.payload,
        targetOrganizationId: input.targetOrganizationId,
        expectedUpdatedAt: input.expectedUpdatedAt,
      }
    },
    async execute({ payload, context, commandContext, expectedUpdatedAt }) {
      const execution = await new CommandBus().execute<OfferCommandInput, Result>(selected.delegatedTarget.id, {
        input: {
          payload, targetId, targetOrganizationId: context.scope.organizationId, expectedUpdatedAt,
        },
        ctx: {
          ...commandContext,
          auth: context.auth,
          container: setup.container,
          selectedOrganizationId: context.scope.organizationId,
          organizationIds: [...(context.scope.allowedOrganizationIds ?? [])],
          organizationScope: null,
        },
      })
      if (!execution.ambient) throw new Error('[internal] Expected an ambient command result handle')
      return execution.ambient
    },
  }
}

describe('compiled server rules in the accepted policy', () => {
  const parent: CrudFormSectionMutationSurfaceFact = {
    ...surface, id: 'example.compiled-parent', kind: 'parent-submit',
    guardedFacade: { method: 'PATCH', routePattern: '/example/products/[productId]' },
    mutationResourceKind: 'example.product', resourceBindingIds: [],
  }
  const rejection = { status: 422, body: { code: 'mutation_guard_rejected', details: { fieldErrors: { sku: 'example.errors.CompileDenied' } } } }

  it('rejects a scoped async callback early and rechecks a real command interceptor rewrite on the final value', async () => {
    const rule = jest.fn<ReturnType<NonNullable<CompiledCrudFormFieldRule['server']>>,
      Parameters<NonNullable<CompiledCrudFormFieldRule['server']>>>(async (value, context) => {
        expect(context).toMatchObject({ fieldId: 'sku', payloadPath: 'sku', actorId: 'actor',
          hostResourceId: 'product-1', scope: { tenantId: 'tenant', organizationId: 'org' } })
        expect(context.values).toEqual({ sku: value })
        return value === 'VALID' ? true : 'example.errors.CompileDenied'
      })
    addManifest(true, parent, async () => ({ code: 'SERVER-PRESERVED' }), undefined, undefined, [],
      { fieldId: 'sku', payloadPath: 'sku', rules: [], server: rule })
    expect(() => structuredClone(getCrudFormSectionManifest().policies.get(crudFormSectionHostKey(address)))).not.toThrow()

    const setupEarly = fixture(parent, 'product-1', policyHeaders('product-1', parent), { sku: 'EARLY-DENIED' })
    await expect(runCrudFormSectionMutation({
      ...setupEarly.options, bodySchema: dataSchema.extend({ code: z.string() }),
    })).rejects.toMatchObject(rejection)
    expect(setupEarly.execute).not.toHaveBeenCalled()

    const setupFinal = fixture(parent, 'product-1')
    const write = jest.fn(async () => ({ id: 'product-1' }))
    registerCommand<OfferCommandInput, Result>({
      id: delegatedTarget.id,
      async execute(input, context) {
        if (!context.transactionalEm) throw new Error('[internal] Expected a transactional EntityManager')
        await context.beforeTransactionalWrite?.(context.transactionalEm, input)
        return write()
      },
    })
    registerCommandInterceptors([{ moduleId: 'example', interceptors: [{
      id: 'example.compiled-change', targetCommand: delegatedTarget.id,
      beforeExecute: async () => ({ ok: true, modifiedInput: { payload: { sku: 'FINAL-DENIED', code: 'SERVER-PRESERVED' } } }),
    }] }])
    await expect(runCrudFormSectionMutation({
      ...setupFinal.options, bodySchema: dataSchema.extend({ code: z.string() }),
      ...runThroughCommandBus(setupFinal, parent, 'product-1'),
    })).rejects.toMatchObject(rejection)
    expect(rule.mock.calls.map(([value]) => value)).toEqual(['EARLY-DENIED', 'VALID', 'VALID', 'FINAL-DENIED'])
    expect(write).not.toHaveBeenCalled()
    expect(setupFinal.events).toEqual(['begin', 'existing-hook', 'rollback'])
  })
})

describe('compiled custom-field storage', () => {
  const parent: CrudFormSectionMutationSurfaceFact = {
    ...surface, id: 'example.custom-field-parent', kind: 'parent-submit',
    guardedFacade: { method: 'PATCH', routePattern: '/example/products/[productId]' },
    mutationResourceKind: 'example.product', resourceBindingIds: [],
  }
  const compiledField = { definitionSetId: 'example.product-fields', entityId: 'example:product', key: 'region', kind: 'text' } as const

  it('checks the installed scoped definition and preserves the value for the original host transaction', async () => {
    addManifest(true, parent, async () => ({ code: 'LOCKED' }), undefined, undefined, [], undefined, compiledField)
    const { options, execute, em } = fixture(parent, 'product-1', policyHeaders('product-1', parent), {
      sku: 'VALID', customFields: { region: 'east' },
    })
    const bodySchema = dataSchema.extend({ code: z.string(), customFields: z.object({ region: z.string() }).strict() })
    const load = jest.mocked(loadCustomFieldDefinitionIndex)
    const knownDefinition = { key: 'region', kind: 'text', label: null, multi: false, priority: 0, updatedAt: 0,
      tenantId: 'tenant', organizationId: 'org' }
    load.mockResolvedValueOnce(new Map([['region', [{ ...knownDefinition, kind: 'number' }]]]))
    await expect(runCrudFormSectionMutation({ ...options, bodySchema })).rejects.toMatchObject(expectedMismatch)
    expect(execute).not.toHaveBeenCalled()

    const ready = fixture(parent, 'product-1', policyHeaders('product-1', parent), { sku: 'VALID', customFields: { region: 'east' } })
    load.mockResolvedValue(new Map([['region', [knownDefinition]]]))
    await expect(runCrudFormSectionMutation({ ...ready.options, bodySchema })).resolves.toEqual({ id: 'product-1' })
    expect(load).toHaveBeenCalledWith({ em, entityIds: 'example:product', tenantId: 'tenant', organizationIds: ['org'] })
    expect(ready.execute).toHaveBeenCalledWith(expect.objectContaining({
      payload: { sku: 'VALID', code: 'LOCKED', customFields: { region: 'east' } },
    }))
  })
})

describe('real command interception at the write boundary', () => {
  it.each([
    { rewrite: { payload: { sku: 'BLOCKED' } }, expected: { status: 422, body: { code: 'mutation_guard_rejected' } } },
    { rewrite: { payload: { sku: 'VALID', cost: 100 } }, expected: expectedMismatch },
    { rewrite: { targetId: 'different-offer' }, expected: expectedMismatch },
    { rewrite: { targetOrganizationId: 'different-org' }, expected: expectedMismatch },
    { rewrite: { expectedUpdatedAt: '2026-11-21T00:00:00.000Z' }, expected: expectedMismatch },
  ])('rejects a rewritten transactional input before snapshots, writes and effects (%j)', async ({ rewrite, expected }) => {
    const setup = fixture()
    const after = jest.fn()
    const audit = jest.fn()
    setup.container.register('actionLogService', asValue({ log: audit }))
    registerCommandInterceptors([{ moduleId: 'example', interceptors: [{
      id: 'example.offer-command-interceptor', targetCommand: delegatedTarget.id,
      beforeExecute: async () => ({ ok: true, modifiedInput: rewrite }),
      afterExecute: after,
    }] }])
    registerCommand<OfferCommandInput, Result>({
      id: delegatedTarget.id,
      prepare() {
        setup.events.push('snapshot')
        return { before: {} }
      },
      captureAfter() {
        setup.events.push('after-snapshot')
        return {}
      },
      buildLog: () => ({ resourceKind: 'example.offer', resourceId: 'offer-1' }),
      async execute(input, context) {
        if (!context.transactionalEm) throw new Error('[internal] Expected a transactional EntityManager')
        setup.events.push('lock')
        await context.beforeTransactionalWrite?.(context.transactionalEm, input)
        setup.events.push('write')
        return { id: input.targetId ?? 'offer-1' }
      },
    })
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      ...runThroughCommandBus(setup, surface, 'offer-1'),
      validateFields: async (payload) => payload.sku === 'BLOCKED' ? { sku: 'example.errors.sku' } : {},
    })).rejects.toMatchObject(expected)
    expect(setup.events).toEqual(['begin', 'lock', 'existing-hook', 'rollback'])
    expect(audit).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
  })

  it('uses the finalized response and gives post-commit guards the authoritative tentative create ID', async () => {
    const create: CrudFormSectionMutationSurfaceFact = {
      ...surface,
      id: 'example.offer-create',
      guardedFacade: { method: 'POST', routePattern: '/example/products/[productId]/offers' },
      delegatedTarget: { kind: 'command', id: 'example.offers.create' },
      requestOperation: 'create',
      optimisticLock: 'none',
    }
    addManifest(true, create)
    const setup = fixture(create, null)
    const afterSuccess = jest.fn(async () => { setup.events.push('after-success') })
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.track-created-offer', targetEntity: 'example.offer', operations: ['create'],
      validate: async () => ({ ok: true, shouldRunAfterSuccess: true }),
      afterSuccess,
    }] }])
    registerCommandInterceptors([{ moduleId: 'example', interceptors: [{
      id: 'example.offer-output', targetCommand: create.delegatedTarget.id,
      afterExecute: async () => {
        setup.events.push('after-execute')
        return { modifiedResult: { id: 'response-id' } }
      },
    }] }])
    registerCommand<OfferCommandInput, Result>({
      id: create.delegatedTarget.id,
      async execute(input, context) {
        if (!context.transactionalEm) throw new Error('[internal] Expected a transactional EntityManager')
        await context.beforeTransactionalWrite?.(context.transactionalEm, input)
        setup.events.push('write')
        return { id: 'created-offer' }
      },
    })
    await expect(runCrudFormSectionMutation({
      ...setup.options,
      ...runThroughCommandBus(setup, create),
    })).resolves.toEqual({ id: 'response-id' })
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'created-offer' }))
    expect(setup.events).toEqual(['begin', 'existing-hook', 'write', 'flush', 'commit', 'after-execute', 'after-success'])
  })
})

describe('scoped extension sinks', () => {
  const parent: CrudFormSectionMutationSurfaceFact = {
    ...surface,
    id: 'example.product-extension-update',
    kind: 'parent-submit',
    guardedFacade: { method: 'PATCH', routePattern: '/example/products/[productId]' },
    delegatedTarget: { kind: 'command', id: 'example.products.extension-update' },
    mutationResourceKind: 'example.product',
    resourceBindingIds: [],
  }
  const remove: CrudFormSectionMutationSurfaceFact = {
    ...parent,
    id: 'example.product-extension-delete',
    kind: 'parent-delete',
    requestOperation: 'delete',
    guardedFacade: { ...parent.guardedFacade, method: 'DELETE' },
    delegatedTarget: { kind: 'command', id: 'example.products.extension-delete' },
  }
  const values = { brand: 'ORBIT' }
  const extensionPayload = { sku: 'VALID', extensions: { example: { ...values, __updatedAt: expectedDate } } }

  function installSink(
    atomicity: 'host-transaction' | 'after-commit' = 'host-transaction',
  ) {
    const undo = jest.fn(async () => undefined)
    const onHostDeleted = jest.fn(async () => ({ before: values, after: null }))
    const persist = jest.fn(async (input: Parameters<CrudFormSectionSink['persist']>[0]) => {
      expect(input.em.isInTransaction()).toBe(true)
      expect(input.hostResourceId).toBe('product-1')
      expect(input.scope).toMatchObject({ tenantId: 'tenant', organizationId: 'org' })
      expect(input.values).toEqual(values)
      return { before: { brand: 'OLD' }, after: input.values }
    })
    const lockRow = jest.fn(async () => ({ values: { brand: 'OLD' }, updatedAt: expectedDate }))
    const load = jest.fn(async () => ({ values: { ...values, undeclared: 'internal' }, updatedAt: expectedDate }))
    const sink = defineCrudFormSectionSink({
      fact: {
        ...address, id: 'example.product-brand', roundTripId: 'example.product-brand@v1',
        ownerModuleId: 'example', targetEntityId: 'example.product-brand',
        payloadPaths: ['extensions.example.brand'], optimisticLock: 'sink-version', atomicity,
        undo: atomicity === 'after-commit' ? 'unsupported' : 'snapshot',
      },
      capabilityId: 'example.product-extension',
      hostDetailEntityId: 'example.product',
      schema: z.object({ brand: z.string().min(1) }).strict(),
      persist, load, lockRow, ...(atomicity === 'host-transaction' ? { undo, onHostDeleted } : {}),
    })
    addManifest(true, parent, undefined, sink, atomicity === 'host-transaction' ? remove : undefined)
    return { sink, undo, persist, lockRow, load, onHostDeleted }
  }

  function otherVariantSink(
    base: CrudFormSectionSink, id: string, overrides: Partial<CrudFormSectionSink['fact']> = {},
  ) {
    const onHostDeleted = jest.fn(async () => ({ before: values, after: null }))
    const sink: CrudFormSectionSink = {
      ...base,
      fact: { ...base.fact, id, roundTripId: `${id}@v1`, formVariant: 'older-form', ...overrides },
      onHostDeleted,
    }
    return { sink, onHostDeleted }
  }

  function scopedFixture(body: unknown = extensionPayload) {
    return fixture(parent, 'product-1', policyHeaders('product-1', parent), body)
  }

  afterEach(() => {
    unregisterCommand(parent.delegatedTarget.id)
    unregisterCommand(remove.delegatedTarget.id)
  })

  it('returns policy conflict for undeclared extension leaves and the flat 422 for sink schema failures', async () => {
    installSink()
    const invalidPath = scopedFixture({ sku: 'VALID', extensions: { example: { ...values, hidden: 'INVALID' } } })
    await expect(runCrudFormSectionMutation(invalidPath.options)).rejects.toMatchObject(expectedMismatch)
    expect(invalidPath.events).toEqual([])
    const invalidValue = scopedFixture({ sku: 'VALID', extensions: { example: { brand: '' } } })
    await expect(runCrudFormSectionMutation(invalidValue.options)).rejects.toMatchObject({
      status: 422, body: {
        error: 'validation_failed', code: 'validation_failed',
        fieldErrors: { 'extensions.example.brand': 'crud_form_section_sink_field_invalid' },
      },
    })
    expect(invalidValue.events).toEqual([])
  })

  function installHost(setup: ReturnType<typeof scopedFixture>, selected = parent) {
    const auditUpdate = jest.fn(async (_input: unknown, em: { isInTransaction(): boolean }) => {
      expect(em.isInTransaction()).toBe(true)
      setup.events.push('update-audit')
      return true
    })
    const logEntry = { id: 'log-1', tenantId: 'tenant', organizationId: 'org', commandId: selected.delegatedTarget.id,
      resourceId: 'product-1', resourceKind: 'example.product', undoToken: 'undo-1',
      contextJson: { host: 'metadata' } as Record<string, unknown> }
    const markUndone = jest.fn(async () => { setup.events.push('mark-undone') })
    const claimForUndo = jest.fn(async () => true)
    setup.container.register('actionLogService', asValue({
      log: jest.fn(async (_input: unknown, em: { isInTransaction(): boolean }) => {
        expect(em.isInTransaction()).toBe(true)
        setup.events.push('log')
        return logEntry
      }),
      updateTransactionalContext: auditUpdate,
      findByUndoToken: jest.fn(async () => logEntry),
      claimForUndo,
      markUndone,
    }))
    registerCommand<OfferCommandInput, Result>({
      id: selected.delegatedTarget.id,
      atomicReplay: true,
      replayAuthorization: { custom: true },
      authorizeReplay: async () => {},
      buildLog: () => ({ resourceKind: 'example.product', resourceId: 'product-1' }),
      async execute(input, context) {
        if (!context.transactionalEm) throw new Error('[internal] Expected a transaction')
        await context.beforeTransactionalWrite?.(context.transactionalEm, input)
        expect(input.payload).toEqual({ sku: 'VALID' })
        setup.events.push('host-write')
        return { id: 'product-1' }
      },
      undo: async ({ ctx }) => {
        expect(ctx.transactionalEm?.isInTransaction()).toBe(true)
        setup.events.push('undo-host')
      },
    })
    registerCommandInterceptors([{ moduleId: 'example', interceptors: [{
      id: 'example.sink-effects', targetCommand: selected.delegatedTarget.id,
      afterExecute: async () => { setup.events.push('after-execute'); return {} },
    }] }])
    return { auditUpdate, logEntry, markUndone, claimForUndo }
  }

  it('commits the combined host and sink snapshot once and restores it inside scoped host undo', async () => {
    const { undo, persist } = installSink()
    const setup = scopedFixture()
    const { auditUpdate, logEntry, markUndone, claimForUndo } = installHost(setup)
    const validateFields = jest.fn(async () => ({}))
    await expect(runCrudFormSectionMutation({
      ...setup.options, ...runThroughCommandBus(setup, parent, 'product-1'), validateFields,
    })).resolves.toEqual({ id: 'product-1' })
    expect(validateFields).toHaveBeenCalledWith(extensionPayload, expect.anything())
    expect(persist).toHaveBeenCalledTimes(1)
    expect(auditUpdate).toHaveBeenCalledWith({
      id: 'log-1', tenantId: 'tenant', organizationId: 'org', context: logEntry.contextJson,
    }, expect.anything())
    expect(logEntry.contextJson.host).toBe('metadata')
    expect(readCrudFormSectionSinkSnapshots(logEntry)).toEqual([{
      owner: 'example', snapshot: expect.objectContaining({
        sinkId: 'example.product-brand', roundTripId: 'example.product-brand@v1', hostResourceId: 'product-1',
        before: { brand: 'OLD' }, after: values,
      }),
    }])
    expect(setup.events).toEqual(['begin', 'existing-hook', 'host-write', 'log', 'update-audit', 'flush', 'commit', 'after-execute'])
    const bus = new CommandBus()
    setup.container.register('em', asValue(setup.em))
    const replayContext = {
      container: setup.container, auth, selectedOrganizationId: 'org', organizationIds: ['org'], organizationScope: null,
    }
    await expect(bus.undo('undo-1', { ...replayContext, auth: { ...auth, tenantId: 'different' } })).rejects.toMatchObject(expectedMismatch)
    setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValueOnce(false)
    await expect(bus.undo('undo-1', replayContext)).rejects.toMatchObject(expectedMismatch)
    expect(setup.rbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(setup.em, auth.sub, [requiredFeature], {
      tenantId: 'tenant', organizationId: 'org',
    })
    expect(claimForUndo).not.toHaveBeenCalled()
    expect(undo).not.toHaveBeenCalled()
    expect(setup.events.slice(-2)).toEqual(['begin', 'rollback'])
    await expect(bus.undo('undo-1', { ...replayContext, selectedOrganizationId: null, organizationIds: null,
      organizationScope: { tenantId: 'tenant', selectedId: null, allowedIds: null, filterIds: null },
    })).resolves.toBeUndefined()
    expect(undo).toHaveBeenCalledTimes(1)
    expect(undo).toHaveBeenCalledWith(expect.objectContaining({
      hostResourceId: 'product-1', scope: { tenantId: 'tenant', organizationId: 'org' },
      snapshot: { before: { brand: 'OLD' }, after: values },
    }))
    expect(markUndone).toHaveBeenCalledTimes(1)
  })

  it('rejects sink undo before claiming when the accepted runtime revision or storage ownership changes', async () => {
    const { sink, undo } = installSink()
    const setup = scopedFixture()
    const { claimForUndo } = installHost(setup)
    await expect(runCrudFormSectionMutation({
      ...setup.options, ...runThroughCommandBus(setup, parent, 'product-1'),
    })).resolves.toEqual({ id: 'product-1' })
    setup.container.register('em', asValue(setup.em))
    const replayContext = {
      container: setup.container, auth, selectedOrganizationId: 'org', organizationIds: ['org'], organizationScope: null,
    }
    const bus = new CommandBus()
    for (const changedFact of [{ roundTripId: 'example.product-brand@v2' }, { targetEntityId: 'example.different-entity' }]) {
      addManifest(true, parent, undefined, { ...sink, fact: { ...sink.fact, ...changedFact } }, remove)
      await expect(bus.undo('undo-1', replayContext)).rejects.toMatchObject(expectedMismatch)
    }
    expect(claimForUndo).not.toHaveBeenCalled()
    expect(undo).not.toHaveBeenCalled()
    expect(setup.events.slice(-4)).toEqual(['begin', 'rollback', 'begin', 'rollback'])
  })

  it('rolls the host write back and suppresses effects after a sink failure or own-version conflict', async () => {
    const { persist, lockRow } = installSink()
    const failedSink = scopedFixture()
    const { auditUpdate } = installHost(failedSink)
    persist.mockRejectedValueOnce(new Error('[internal] Sink write failed'))
    await expect(runCrudFormSectionMutation({
      ...failedSink.options, ...runThroughCommandBus(failedSink, parent, 'product-1'),
    })).rejects.toThrow('Sink write failed')
    expect(auditUpdate).not.toHaveBeenCalled()
    expect(failedSink.events).toEqual(['begin', 'existing-hook', 'host-write', 'log', 'rollback'])
    unregisterCommand(parent.delegatedTarget.id)

    const staleSink = scopedFixture()
    installHost(staleSink)
    lockRow.mockResolvedValueOnce({ values: { brand: 'CHANGED' }, updatedAt: '2026-11-21T00:00:00.000Z' })
    await expect(runCrudFormSectionMutation({
      ...staleSink.options, ...runThroughCommandBus(staleSink, parent, 'product-1'),
    })).rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict', expectedUpdatedAt: expectedDate } })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(staleSink.events).toEqual(['begin', 'existing-hook', 'host-write', 'log', 'rollback'])
  })

  it('keeps successful host response with an additive warning after an opted-in sink fails', async () => {
    const { persist } = installSink('after-commit')
    const setup = scopedFixture()
    persist.mockRejectedValueOnce(new Error('[internal] Sink write failed'))
    await expect(runCrudFormSectionMutation(setup.options)).resolves.toEqual({
      id: 'product-1', extensionWarnings: [{ sinkId: 'example.product-brand', code: 'extension_sink_failed' }],
    })
    expect(setup.events).toEqual(['begin', 'existing-hook', 'write', 'flush', 'commit', 'begin', 'rollback'])
  })

  it.each(['hard', 'soft'] as const)('runs sink deletion inside a %s host-delete policy only when hard', async (deleteMode) => {
    const { onHostDeleted } = installSink()
    const setup = fixture(remove, 'product-1')
    const { auditUpdate, logEntry } = installHost(setup, remove)
    await expect(runCrudFormSectionMutation({
      ...setup.options, operation: 'delete', deleteMode, ...runThroughCommandBus(setup, remove, 'product-1'),
    })).resolves.toEqual({ id: 'product-1' })
    if (deleteMode === 'hard') {
      expect(onHostDeleted).toHaveBeenCalledWith(expect.objectContaining({
        hostResourceId: 'product-1', em: setup.em, scope,
      }))
      expect(auditUpdate).toHaveBeenCalledTimes(1)
      expect(readCrudFormSectionSinkSnapshots(logEntry)[0]?.snapshot).toMatchObject({ before: values, after: null })
    } else {
      expect(onHostDeleted).not.toHaveBeenCalled()
      expect(auditUpdate).not.toHaveBeenCalled()
    }
  })

  it('runs applicable hard-delete sinks across registered variants and only once per storage row', async () => {
    const { sink, onHostDeleted } = installSink()
    const duplicate = otherVariantSink(sink, 'example.product-brand-z')
    const historical = otherVariantSink(sink, 'example.product-history', {
      formOperation: 'create', targetEntityId: 'example.product-history',
    })
    const unrelated = otherVariantSink(sink, 'example.product-unrelated', {
      hostId: 'example.different-product', targetEntityId: 'example.elsewhere',
    })
    addManifest(true, parent, undefined, sink, remove, [duplicate.sink, historical.sink, unrelated.sink])
    const setup = fixture(remove, 'product-1')
    const { logEntry } = installHost(setup, remove)
    await expect(runCrudFormSectionMutation({
      ...setup.options, operation: 'delete', deleteMode: 'hard', ...runThroughCommandBus(setup, remove, 'product-1'),
    })).resolves.toEqual({ id: 'product-1' })
    expect(onHostDeleted).toHaveBeenCalledTimes(1)
    expect(historical.onHostDeleted).toHaveBeenCalledWith(expect.objectContaining({
      hostResourceId: 'product-1', em: setup.em, scope,
    }))
    expect(duplicate.onHostDeleted).not.toHaveBeenCalled()
    expect(unrelated.onHostDeleted).not.toHaveBeenCalled()
    expect(readCrudFormSectionSinkSnapshots(logEntry).map(({ snapshot }) => snapshot.sinkId))
      .toEqual(['example.product-history', 'example.product-brand'])
  })

  it('rolls back host hard deletion when a historical variant sink fails', async () => {
    const { sink, onHostDeleted } = installSink()
    const historical = otherVariantSink(sink, 'example.product-history', { targetEntityId: 'example.product-history' })
    historical.onHostDeleted.mockRejectedValueOnce(new Error('[internal] Historical cleanup failed'))
    addManifest(true, parent, undefined, sink, remove, [historical.sink])
    const setup = fixture(remove, 'product-1')
    const { auditUpdate } = installHost(setup, remove)
    await expect(runCrudFormSectionMutation({
      ...setup.options, operation: 'delete', deleteMode: 'hard', ...runThroughCommandBus(setup, remove, 'product-1'),
    })).rejects.toThrow('Historical cleanup failed')
    expect(onHostDeleted).toHaveBeenCalledTimes(1)
    expect(auditUpdate).not.toHaveBeenCalled()
    expect(setup.events).toEqual(['begin', 'existing-hook', 'host-write', 'log', 'rollback'])
  })

  it('does not run host deletion sinks for a hard-delete section action on a child', async () => {
    const { sink, onHostDeleted } = installSink()
    const removeOffer: CrudFormSectionMutationSurfaceFact = {
      ...surface,
      requestOperation: 'delete',
      guardedFacade: { ...surface.guardedFacade, method: 'DELETE' },
    }
    addManifest(true, removeOffer, undefined, undefined, undefined, [sink])
    const setup = fixture(removeOffer, 'offer-1')
    await expect(runCrudFormSectionMutation({
      ...setup.options, operation: 'delete', deleteMode: 'hard',
    })).resolves.toEqual({ id: 'offer-1' })
    expect(onHostDeleted).not.toHaveBeenCalled()
    expect(setup.events).toEqual(['begin', 'existing-hook', 'write', 'flush', 'commit'])
  })

  it('only enriches detail with declared fields for the authorized tenant, organization, and feature', async () => {
    const { load } = installSink()
    const [{ enrichers: [enricher] }] = buildCrudFormSectionSinkEnrichers(getCrudFormSectionManifest())
    const setup = scopedFixture()
    const detail = { id: 'product-1', tenantId: 'tenant', organizationId: 'org' }
    const context = {
      tenantId: 'tenant', organizationId: 'org', userId: 'actor', em: setup.container.resolve('em'),
      container: setup.container, userFeatures: ['example.*'],
    }
    expect(enricher.detailOnly).toBe(true)
    await expect(enricher.enrichOne(detail, { ...context, organizationId: 'another' })).resolves.toEqual(detail)
    await expect(enricher.enrichOne(detail, { ...context, userFeatures: [] })).resolves.toEqual(detail)
    expect(load).not.toHaveBeenCalled()
    await expect(enricher.enrichOne(detail, context)).resolves.toEqual({
      ...detail, _extensions: { example: { ...values, __updatedAt: expectedDate } },
    })
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('write-key pin around an ambient section mutation (D13)', () => {
  const originalEnv = { ...process.env }
  const keyBytes = Buffer.alloc(32, 3).toString('base64')

  function pinnedSetup(keyAvailableAtStart: boolean) {
    const setup = fixture()
    const state = { available: keyAvailableAtStart }
    const kms: KmsService = {
      isHealthy: () => state.available,
      getTenantDek: async (keyId: string) => (state.available ? { tenantId: keyId, key: keyBytes, fetchedAt: Date.now() } : null),
      createTenantDek: async (keyId: string) => (state.available ? { tenantId: keyId, key: keyBytes, fetchedAt: Date.now() } : null),
      getCachedTenantDek: () => null,
    }
    const encryption = new TenantDataEncryptionService({ execute: async () => [] } as never, { kms, isolatedKeyCache: true })
    const sealedWith: Array<{ write: string; key: string | null }> = []
    const seal = async (write: string) => {
      const dek = await encryption.requireWriteDek(scope.tenantId)
      sealedWith.push({ write, key: dek?.key ?? null })
    }
    const loseKey = () => {
      state.available = false
      encryption.invalidateDek(scope.tenantId)
    }
    setup.container.register({
      tenantEncryptionService: asValue(encryption),
      actionLogService: asValue({ log: jest.fn(async () => { await seal('action_log'); return { id: 'log-1' } }) }),
      dataEngine: asValue({
        flushOrmEntityChanges: jest.fn(async () => { await seal('index_document') }),
        createCommandTransactionScope: () => ({
          dataEngine: { flushOrmEntityChanges: jest.fn(async () => undefined) },
          complete: async (outcome: string) => {
            if (outcome === 'committed') await seal('index_document')
          },
        }),
      }),
    })
    const commit = setup.em.commit
    setup.em.commit = async () => {
      loseKey()
      await commit()
    }
    registerCommand<OfferCommandInput, Result>({
      id: delegatedTarget.id,
      buildLog: () => ({ resourceKind: 'example.offer', resourceId: 'offer-1', tenantId: scope.tenantId }),
      async execute(input, context) {
        if (!context.transactionalEm) throw new Error('[internal] Expected a transactional EntityManager')
        await context.beforeTransactionalWrite?.(context.transactionalEm, input)
        setup.events.push('write')
        return { id: input.targetId ?? 'offer-1' }
      },
    })
    return { setup, sealedWith }
  }

  beforeEach(() => {
    process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes' }
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete process.env.OM_KMS_DRIVER
  })

  afterAll(() => {
    process.env = { ...originalEnv }
  })

  it('seals the audit row and the deferred index document with the pinned key when the key is lost before the outer commit', async () => {
    const { setup, sealedWith } = pinnedSetup(true)

    await expect(runCrudFormSectionMutation({
      ...setup.options,
      ...runThroughCommandBus(setup, surface, 'offer-1'),
    })).resolves.toEqual({ id: 'offer-1' })

    expect(setup.events).toEqual(expect.arrayContaining(['write', 'commit']))
    expect(sealedWith.length).toBeGreaterThanOrEqual(2)
    expect(sealedWith).toEqual(expect.arrayContaining([
      { write: 'action_log', key: keyBytes },
      { write: 'index_document', key: keyBytes },
    ]))
    expect(sealedWith.every(({ key }) => key === keyBytes)).toBe(true)
  })

  it('refuses before the outer transaction writes anything when no key is available at the start', async () => {
    const { setup, sealedWith } = pinnedSetup(false)

    await expect(runCrudFormSectionMutation({
      ...setup.options,
      ...runThroughCommandBus(setup, surface, 'offer-1'),
    })).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })

    expect(setup.events).toEqual([])
    expect(sealedWith).toEqual([])
  })
})
