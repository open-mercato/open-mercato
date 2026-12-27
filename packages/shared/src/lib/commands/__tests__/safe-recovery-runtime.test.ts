import { it, expect, jest } from '@jest/globals'
import { createContainer } from 'awilix'
import { createHmac } from 'node:crypto'
import { buildSafeRecoveryIntent, bindSafeRecoveryHook } from '../safe-recovery-intent'
import { createSafeRecoveryContracts } from '../safe-recovery-contracts'
import { createCommandRecoveryPurposeKeys } from '../safe-recovery-keys'
import { SafeCommandPreconditionError } from '../safe-recovery-contract'
import { isCrudHttpError, translateCrudErrorBody } from '../../crud/errors'
import { SafeCommandRecovery, type SafeRecoveryContract, type SafeRecoveryInvocation } from '../safe-recovery'
import type { CommandOperationLedger, CommandRecoveryPurposeKeys } from '../safe-recovery-ledger'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: null }
const invocation: SafeRecoveryInvocation = { commandId: 'fixture.update', mode: 'execute', realm: 'fixture', sourceLogId: null, input: { value: 'original' }, ctx: { container: createContainer(), auth: { sub: 'user', tenantId: scope.tenantId, orgId: null }, organizationScope: null, selectedOrganizationId: null, organizationIds: null } }

it('binds relevant non-body intent and refuses undeclared headers or context without serializing credentials', () => {
  const request = new Request('http://localhost/target?mode=soft', { method: 'PUT', headers: { authorization: 'fixture-token', 'x-om-ext-optimistic-lock-expected-updated-at': '2026-12-18T00:00:00.000Z' } })
  const first = buildSafeRecoveryIntent({ ...invocation, ctx: { ...invocation.ctx, request, bulkImport: { skipEvents: true } } }, { value: 'original' })
  expect(JSON.stringify(first)).not.toContain('fixture-token')
  expect(JSON.stringify(first)).toContain('original')
  expect(buildSafeRecoveryIntent({ ...invocation, ctx: { ...invocation.ctx, request, bulkImport: { skipEvents: false } } }, { value: 'original' })).not.toEqual(first)
  expect(() => buildSafeRecoveryIntent({ ...invocation, ctx: { ...invocation.ctx, request: new Request('http://localhost', { headers: { 'x-unrepresented-policy': 'different' } }) } }, {})).toThrow(SafeCommandPreconditionError)
  expect(() => buildSafeRecoveryIntent({ ...invocation, ctx: Object.assign({ ...invocation.ctx }, { hiddenMutationPolicy: true }) }, {})).toThrow(SafeCommandPreconditionError)
})

it('requires a server-bound hook identity and parameters rather than hashing a function or caller label', () => {
  const unbound = async () => undefined
  expect(() => buildSafeRecoveryIntent({ ...invocation, ctx: { ...invocation.ctx, beforeTransactionalWrite: unbound } }, {})).toThrow(SafeCommandPreconditionError)
  const first = bindSafeRecoveryHook(async () => undefined, { id: 'fixture.guard', version: '1', parameters: { expected: 'old' } })
  const second = bindSafeRecoveryHook(async () => undefined, { id: 'fixture.guard', version: '1', parameters: { expected: 'new' } })
  expect(buildSafeRecoveryIntent({ ...invocation, ctx: { ...invocation.ctx, beforeTransactionalWrite: first } }, {})).not.toEqual(buildSafeRecoveryIntent({ ...invocation, ctx: { ...invocation.ctx, beforeTransactionalWrite: second } }, {}))
  expect(() => bindSafeRecoveryHook(first, { id: 'fixture.guard', version: '2', parameters: {} })).toThrow(SafeCommandPreconditionError)
})

const descriptor = (version: string): SafeRecoveryContract => ({
  id: 'fixture', version, normalizerVersion: version, intentManifestVersion: version, resultCodec: `json/${version}`, commandId: invocation.commandId, mode: invocation.mode, realm: invocation.realm,
  isReady() { return true },
  async authorizeCurrent() { throw new Error('[internal] Not executed by registry test') },
  normalize(value) { return value.input }, prepareInput(value) { return value.input }, async authorizeMutation() {}, materialize() { return [] }, validateResult(result) { return result }, validateStage() {}, async publishStage() {},
})

it('retains the recorded version across a current-contract change and rejects ambiguous registration', () => {
  const first = descriptor('1'), second = descriptor('2')
  const registry = createSafeRecoveryContracts([{ contract: first, current: false }, { contract: second, current: true }])
  expect(registry.current(invocation).version).toBe('2')
  expect(registry.historical({ contractId: first.id, contractVersion: first.version, normalizerVersion: first.normalizerVersion, intentManifestVersion: first.intentManifestVersion, resultCodec: first.resultCodec }).version).toBe('1')
  expect(() => registry.historical({ contractId: first.id, contractVersion: first.version, normalizerVersion: 'missing', intentManifestVersion: first.intentManifestVersion, resultCodec: first.resultCodec })).toThrow(SafeCommandPreconditionError)
  expect(() => createSafeRecoveryContracts([{ contract: descriptor('1'), current: true }, { contract: descriptor('2'), current: true }])).toThrow('Ambiguous current')
})

it('never treats DEK accessors as a managed purpose-key capability and compares recorded key versions locally', async () => {
  const legacy = { isHealthy: () => true, async getTenantDek() { return null }, async createTenantDek() { return null } }
  await expect(createCommandRecoveryPurposeKeys(legacy).currentForIssuance(scope)).rejects.toMatchObject({ reason: 'key_unavailable' })
  const providerCompare = jest.fn(async () => false)
  const managed = createCommandRecoveryPurposeKeys({ ...legacy, commandRecoveryPurposeKeys: {
    async currentForIssuance() { return { keyId: 'new', algorithm: 'HMAC-SHA256', canonicalizerVersion: '1' } },
    async compute(_scope, keyId, domain, bytes) { return createHmac('sha256', `fixture-only-${keyId}`).update(domain).update(bytes).digest('hex') },
    compare: providerCompare, async canRetainReferences() { return true },
  } })
  const original = await managed.compute(scope, 'old', 'command-recovery-intent/v1', 'original')
  expect((await managed.currentForIssuance(scope)).keyId).toBe('new')
  expect(await managed.compare(scope, 'old', 'command-recovery-intent/v1', 'original', original)).toBe(true)
  expect(await managed.compare(scope, 'new', 'command-recovery-intent/v1', 'original', original)).toBe(false)
  expect(providerCompare).not.toHaveBeenCalled()
})

it('reuses the existing CRUD/undo/redo HTTP error marker and localizes the public body without internal details', () => {
  const error = new SafeCommandPreconditionError('migration_required')
  expect(isCrudHttpError(error)).toBe(true)
  expect(error.status).toBe(409)
  expect(translateCrudErrorBody(error.body, () => 'Localized recovery instruction')).toMatchObject({ error: 'Localized recovery instruction', code: 'COMMAND_RECOVERY_MIGRATION_REQUIRED' })
  expect(JSON.stringify(error.body)).not.toContain('[internal]')
})

it('normalizes equivalent optimistic versions to the existing framework UTC representation', () => {
  const withToken = (token: string) => buildSafeRecoveryIntent({ ...invocation, ctx: { ...invocation.ctx, request: new Request('http://localhost/target', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': token } }) } }, {})
  expect(withToken('2026-12-18T00:00:00Z')).toEqual(withToken('2026-12-18T01:00:00+01:00'))
  expect(() => withToken('invalid-version')).toThrow(SafeCommandPreconditionError)
})

it('sanitizes a contract-readiness outage before any issuance or authority write and emits sanitized diagnostics', async () => {
  const issue = jest.fn()
  const telemetry = await import('../../telemetry/runtime')
  const reported: Array<{ error: unknown; context: unknown }> = []
  const unregister = telemetry.registerTelemetryErrorReporter((error, context) => {
    reported.push({ error, context })
  })
  const contract: SafeRecoveryContract = {
    ...descriptor('1'),
    async isReady() { throw new Error('[internal] Private adapter readiness failure') },
    async authorizeCurrent() {
      return { ...scope, realm: invocation.realm, commandId: invocation.commandId, mode: invocation.mode, sourceLogId: null,
        principal: { kind: 'user', subjectId: invocation.ctx.auth!.sub, credentialId: null, actorId: null, onBehalfOfId: null, delegationSource: null },
        contractId: this.id, contractVersion: this.version, normalizerVersion: this.normalizerVersion, intentManifestVersion: this.intentManifestVersion, resultCodec: this.resultCodec }
    },
  }
  try {
    const recovery = new SafeCommandRecovery({ issue } as unknown as CommandOperationLedger, {} as CommandRecoveryPurposeKeys, createSafeRecoveryContracts([{ contract, current: true }]))
    await expect(recovery.issue(invocation)).rejects.toMatchObject({ reason: 'protocol_unready', status: 503, mutationStarted: false })
    expect(issue).not.toHaveBeenCalled()
    expect(reported).toHaveLength(1)
    expect(reported[0].context).toMatchObject({
      module: 'commands',
      code: 'commands.recovery.contract_readiness_check',
      attributes: {
        'command.id': invocation.commandId,
        'command.recovery.contract_id': contract.id,
        'command.recovery.stage': 'contract_readiness_check',
      },
    })
  } finally {
    unregister()
  }
})
