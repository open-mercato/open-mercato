import { it } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { createContainer, asValue, InjectionMode } from 'awilix'
import { z } from 'zod'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { registerCommand } from '@open-mercato/shared/lib/commands/registry'
import { canonicalizeSafeIntent } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import { createCommandRecoveryPurposeKeys } from '@open-mercato/shared/lib/commands/safe-recovery-keys'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import type { SafeRecoveryContract, SafeRecoveryInvocation } from '@open-mercato/shared/lib/commands/safe-recovery'
import { CommandRecoveryNamespace, CommandRecoveryOperation } from '../../../data/entities'
import defaultEncryptionMaps from '../../../encryption'
import { AuditCommandOperationLedger } from '../../commandOperationLedger'

const worker = process.env.OM_RECOVERY_CHILD_CASE ? it : it.skip

worker('runs only as an explicitly selected owned crash probe', async () => {
  const config = z.object({ host: z.string().min(1), port: z.number().int().positive(), user: z.string().min(1), password: z.string().min(1), dbName: z.string().min(1), key: z.string().min(1) }).parse(JSON.parse(readFileSync(process.env.OM_RECOVERY_TEST_CONFIG!, 'utf8')))
  const scenario = z.object({ tenantId: z.string().uuid(), organizationId: z.string().uuid(), actorId: z.string().uuid(), atomic: z.boolean(), identity: z.object({ protocol: z.literal('command-recovery/v1'), namespaceId: z.string().uuid(), operationId: z.string().uuid(), issuanceId: z.string().uuid() }) }).parse(JSON.parse(readFileSync(process.env.OM_RECOVERY_CHILD_CASE!, 'utf8')))
  const { tenantId, organizationId } = scenario
  const scope = { tenantId, organizationId }
  const orm = await MikroORM.init({ driver: PostgreSqlDriver, entities: [CommandRecoveryNamespace, CommandRecoveryOperation], host: config.host, port: config.port, user: config.user, password: config.password, dbName: config.dbName, pool: { min: 0, max: 2 } })
  registerEntityIds({ audit_logs: { command_recovery_operation: 'audit_logs:command_recovery_operation', command_recovery_namespace: 'audit_logs:command_recovery_namespace' } })
  registerModules([])
  const kms = {
    isHealthy: () => true,
    async getTenantDek(id: string) { return { tenantId: id, key: config.key, fetchedAt: Date.now() } },
    async createTenantDek() { return null },
    commandRecoveryPurposeKeys: {
      async currentForIssuance() { return { keyId: 'fixture-key-1', algorithm: 'HMAC-SHA256' as const, canonicalizerVersion: '1' as const } },
      async compute(_scope: unknown, keyId: string, domain: string, bytes: string) { return createHmac('sha256', config.key).update(canonicalizeSafeIntent({ keyId, domain, bytes })).digest('hex') },
      async compare() { return false },
      async canRetainReferences() { return true },
    },
  }
  const em = orm.em.fork()
  const encryption = new TenantDataEncryptionService(em, { kms, isolatedKeyCache: true, defaultEncryptionMaps })
  const contract: SafeRecoveryContract = {
    id: 'test.safe', version: '1', normalizerVersion: '1', intentManifestVersion: '1', resultCodec: 'json/1', commandId: 'test.safe.recovery', mode: 'execute', realm: 'fixture',
    isReady() { return true },
    async authorizeCurrent(invocation) { return { ...scope, realm: 'fixture', commandId: this.commandId, mode: 'execute', sourceLogId: null, principal: { kind: 'user', subjectId: invocation.ctx.auth!.sub, credentialId: null, actorId: null, onBehalfOfId: null, delegationSource: null }, contractId: this.id, contractVersion: this.version, normalizerVersion: this.normalizerVersion, intentManifestVersion: this.intentManifestVersion, resultCodec: this.resultCodec } },
    normalize(invocation) { return { body: z.object({ value: z.string() }).strict().parse(invocation.input) } },
    prepareInput(invocation) { return invocation.input },
    async authorizeMutation() {},
    validateResult(result) { return result },
    materialize() { return [] },
    validateStage() {},
    async publishStage() {},
  }
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ em: asValue(em), tenantEncryptionService: asValue(encryption), commandOperationLedger: asValue(new AuditCommandOperationLedger(em, encryption)), commandRecoveryPurposeKeys: asValue(createCommandRecoveryPurposeKeys(kms)), commandRecoveryContracts: asValue({ current: () => contract, historical: () => contract }), actionLogService: asValue({ async log() { return null } }) })
  const invocation: SafeRecoveryInvocation = { commandId: contract.commandId, mode: 'execute', realm: 'fixture', sourceLogId: null, input: { value: 'original' }, ctx: { container, auth: { sub: scenario.actorId, tenantId, orgId: organizationId }, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId] } }
  registerCommand({ id: contract.commandId, atomicWrite: scenario.atomic, async execute(input, ctx) { await (ctx.transactionalEm ?? em).execute('insert into recovery_fixture_writes (value) values (?)', [z.object({ value: z.string() }).parse(input).value]); process.exit(79) } })
  try { await new CommandBus().executeSafeOperation(scenario.identity, invocation) } finally { await orm.close(true) }
  throw new Error('[internal] Crash fixture never reached the domain-write boundary')
}, 15000)
