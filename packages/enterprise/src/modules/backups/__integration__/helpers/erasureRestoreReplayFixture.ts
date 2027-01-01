import { execFile as execFileCallback } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { Client } from 'pg'
import { ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation } from '@open-mercato/core/modules/audit_logs/data/entities'
import auditLogsPrivacy from '@open-mercato/core/modules/audit_logs/privacy'
import { createCommandRecoveryPrivacyHandler } from '@open-mercato/core/modules/audit_logs/lib/commandRecoveryPrivacy'
import { createAuditLogsPrivacyHandler } from '@open-mercato/core/modules/audit_logs/lib/privacy'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import {
  ConsentEvent,
  ConsentSubject,
  LoginToken,
  PasswordReset,
  Role,
  RoleAcl,
  Session,
  SidebarVariant,
  User,
  UserAcl,
  UserConsent,
  UserRole,
  UserSidebarPreference,
} from '@open-mercato/core/modules/auth/data/entities'
import authPrivacy from '@open-mercato/core/modules/auth/privacy'
import { computeConsentIntegrityHash } from '@open-mercato/core/modules/auth/lib/consentIntegrity'
import { createAuthPrivacyHandler } from '@open-mercato/core/modules/auth/lib/privacy'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import configsPrivacy from '@open-mercato/core/modules/configs/privacy'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import {
  CustomerRole,
  CustomerRoleAcl,
  CustomerUser,
  CustomerUserAcl,
  CustomerUserEmailVerification,
  CustomerUserInvitation,
  CustomerUserPasswordReset,
  CustomerUserRole,
  CustomerUserSession,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import customerAccountsPrivacy from '@open-mercato/core/modules/customer_accounts/privacy'
import { createCustomerAccountsPrivacyHandler } from '@open-mercato/core/modules/customer_accounts/lib/privacy'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import {
  CustomerActivity,
  CustomerAddress,
  CustomerComment,
  CustomerCompanyProfile,
  CustomerContactPoint,
  CustomerDeal,
  CustomerDealCompanyLink,
  CustomerDealPersonLink,
  CustomerDealStageTransition,
  CustomerEmailConversationShare,
  CustomerEmailThreadSummary,
  CustomerEmailThreadSummaryEpoch,
  CustomerEntity,
  CustomerEntityRole,
  CustomerInteraction,
  CustomerLabel,
  CustomerLabelAssignment,
  CustomerPersonCompanyLink,
  CustomerPersonCompanyRole,
  CustomerPersonProfile,
  CustomerTag,
  CustomerTagAssignment,
  CustomerTodoLink,
} from '@open-mercato/core/modules/customers/data/entities'
import customersPrivacy from '@open-mercato/core/modules/customers/privacy'
import { createCustomersEmailThreadSummaryPrivacyHandler } from '@open-mercato/core/modules/customers/lib/emailThreadSummaryPrivacy'
import { createCustomersPrivacyHandler } from '@open-mercato/core/modules/customers/lib/privacy'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import directoryPrivacy from '@open-mercato/core/modules/directory/privacy'
import { CustomEntity, CustomEntityStorage, CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import entitiesPrivacy from '@open-mercato/core/modules/entities/privacy'
import { createEntitiesCustomRecordsPrivacyHandler } from '@open-mercato/core/modules/entities/lib/custom-entity-privacy-handler'
import { createEntitiesPrivacyHandler, createEntitiesPrivacyService } from '@open-mercato/core/modules/entities/lib/privacy'
import {
  EntityIndexRow,
  SearchTokenBackfillState,
  SearchTokenEntityType,
  SearchTokenField,
} from '@open-mercato/core/modules/query_index/data/entities'
import queryIndexPrivacy from '@open-mercato/core/modules/query_index/privacy'
import { createQueryIndexPrivacyHandler } from '@open-mercato/core/modules/query_index/lib/privacy'
import { Migration20261208000000_query_index_compact_search_tokens } from '@open-mercato/core/modules/query_index/migrations/Migration20261208000000_query_index_compact_search_tokens'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { getModules, registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import type { PrivacyEraseMode, PrivacyHardDeletePolicy, PrivacyIdentifier, PrivacySubject } from '@open-mercato/shared/modules/privacy'
import { BackupRun } from '@open-mercato/enterprise/modules/backups/data/entities'
import backupsPrivacy from '@open-mercato/enterprise/modules/backups/privacy'
import { runBackupCli } from '@open-mercato/enterprise/modules/backups/lib/engine/cli/main'
import { generateX25519Identity, identityToRecipient } from '@open-mercato/enterprise/modules/backups/lib/engine/crypto'
import { DataExitPart, DataExitPartFile, DataExitRun, DataExitRunItem } from '@open-mercato/enterprise/modules/data_exit/data/entities'
import dataExitPrivacy from '@open-mercato/enterprise/modules/data_exit/privacy'
import { authorizeCliOperator } from '@open-mercato/enterprise/modules/data_exit/lib/cliAuth'
import { requiredFeaturesForErasureMode } from '@open-mercato/enterprise/modules/data_exit/lib/erasureFeatures'
import { createDataExitPrivacyHandler } from '@open-mercato/enterprise/modules/data_exit/lib/privacy'
import { createRunLifecycleHooks } from '@open-mercato/enterprise/modules/data_exit/lib/runHooks'
import { createRunWorkerDeps } from '@open-mercato/enterprise/modules/data_exit/lib/runService'
import { processDataExitRun } from '@open-mercato/enterprise/modules/data_exit/lib/runWorker'
import { createDataExitSubjectErasureService } from '@open-mercato/enterprise/modules/data_exit/lib/subjectErasureService'
import {
  readEncryptedReplayRegister,
  selectReplayEntriesAfterBackup,
  writeEncryptedReplayRegister,
  type ExternalErasureReplayEntry,
  type ExternalErasureReplayRegister,
} from './erasureReplayRegister'

const execFile = promisify(execFileCallback)

const REPLAY_FIXTURE_ENTITIES = [
  Tenant,
  Organization,
  ModuleConfig,
  BackupRun,
  User,
  Role,
  RoleAcl,
  UserRole,
  UserAcl,
  Session,
  PasswordReset,
  LoginToken,
  UserSidebarPreference,
  SidebarVariant,
  UserConsent,
  ConsentSubject,
  ConsentEvent,
  CustomerEntity,
  CustomerPersonProfile,
  CustomerCompanyProfile,
  CustomerAddress,
  CustomerContactPoint,
  CustomerComment,
  CustomerActivity,
  CustomerInteraction,
  CustomerDeal,
  CustomerDealPersonLink,
  CustomerDealCompanyLink,
  CustomerDealStageTransition,
  CustomerTag,
  CustomerTagAssignment,
  CustomerLabel,
  CustomerLabelAssignment,
  CustomerPersonCompanyLink,
  CustomerPersonCompanyRole,
  CustomerEntityRole,
  CustomerTodoLink,
  CustomerEmailConversationShare,
  CustomerEmailThreadSummary,
  CustomerEmailThreadSummaryEpoch,
  CustomerUser,
  CustomerRole,
  CustomerRoleAcl,
  CustomerUserRole,
  CustomerUserAcl,
  CustomerUserSession,
  CustomerUserEmailVerification,
  CustomerUserPasswordReset,
  CustomerUserInvitation,
  ActionLog,
  CommandRecoveryNamespace,
  CommandRecoveryOperation,
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldValue,
  EntityIndexRow,
  SearchTokenEntityType,
  SearchTokenField,
  SearchTokenBackfillState,
  DataExitRun,
  DataExitRunItem,
  DataExitPart,
  DataExitPartFile,
]

const REPLAY_FIXTURE_ENTITY_IDS = {
  directory: { tenant: 'directory:tenant', organization: 'directory:organization' },
  configs: { module_config: 'configs:module_config' },
  backups: { backup_run: 'backups:backup_run' },
  auth: {
    user: 'auth:user',
    role: 'auth:role',
    role_acl: 'auth:role_acl',
    user_role: 'auth:user_role',
    user_acl: 'auth:user_acl',
    session: 'auth:session',
    password_reset: 'auth:password_reset',
    user_sidebar_preference: 'auth:user_sidebar_preference',
    sidebar_variant: 'auth:sidebar_variant',
    user_consent: 'auth:user_consent',
    consent_subject: 'auth:consent_subject',
    consent_event: 'auth:consent_event',
  },
  customers: {
    customer_entity: 'customers:customer_entity',
    customer_person_profile: 'customers:customer_person_profile',
    customer_company_profile: 'customers:customer_company_profile',
    customer_address: 'customers:customer_address',
    customer_contact_point: 'customers:customer_contact_point',
    customer_comment: 'customers:customer_comment',
    customer_activity: 'customers:customer_activity',
    customer_interaction: 'customers:customer_interaction',
    customer_deal: 'customers:customer_deal',
    customer_deal_person_link: 'customers:customer_deal_person_link',
    customer_deal_company_link: 'customers:customer_deal_company_link',
    customer_deal_stage_transition: 'customers:customer_deal_stage_transition',
    customer_tag: 'customers:customer_tag',
    customer_tag_assignment: 'customers:customer_tag_assignment',
    customer_label: 'customers:customer_label',
    customer_label_assignment: 'customers:customer_label_assignment',
    customer_person_company_link: 'customers:customer_person_company_link',
    customer_person_company_role: 'customers:customer_person_company_role',
    customer_entity_role: 'customers:customer_entity_role',
    customer_todo_link: 'customers:customer_todo_link',
    customer_email_conversation_share: 'customers:customer_email_conversation_share',
    customer_email_thread_summary: 'customers:customer_email_thread_summary',
    customer_email_thread_summary_epoch: 'customers:customer_email_thread_summary_epoch',
  },
  customer_accounts: {
    customer_user: 'customer_accounts:customer_user',
    customer_role: 'customer_accounts:customer_role',
    customer_role_acl: 'customer_accounts:customer_role_acl',
    customer_user_role: 'customer_accounts:customer_user_role',
    customer_user_acl: 'customer_accounts:customer_user_acl',
    customer_user_session: 'customer_accounts:customer_user_session',
    customer_user_email_verification: 'customer_accounts:customer_user_email_verification',
    customer_user_password_reset: 'customer_accounts:customer_user_password_reset',
    customer_user_invitation: 'customer_accounts:customer_user_invitation',
  },
  audit_logs: {
    action_log: 'audit_logs:action_log',
    command_recovery_namespace: 'audit_logs:command_recovery_namespace',
    command_recovery_operation: 'audit_logs:command_recovery_operation',
  },
  entities: {
    custom_entity: 'entities:custom_entity',
    custom_entity_storage: 'entities:custom_entity_storage',
    custom_field_def: 'entities:custom_field_def',
    custom_field_value: 'entities:custom_field_value',
  },
  query_index: {
    entity_index_row: 'query_index:entity_index_row',
    search_token_entity_type: 'query_index:search_token_entity_type',
    search_token_field: 'query_index:search_token_field',
    search_token_backfill_state: 'query_index:search_token_backfill_state',
  },
  data_exit: {
    data_exit_run: 'data_exit:data_exit_run',
    data_exit_run_item: 'data_exit:data_exit_run_item',
    data_exit_part: 'data_exit:data_exit_part',
    data_exit_part_file: 'data_exit:data_exit_part_file',
  },
}

const REPLAY_FIXTURE_MODULES: Module[] = [
  { id: 'directory', privacy: directoryPrivacy },
  { id: 'configs', privacy: configsPrivacy },
  { id: 'backups', privacy: backupsPrivacy },
  { id: 'auth', privacy: authPrivacy },
  { id: 'customers', privacy: customersPrivacy },
  { id: 'customer_accounts', privacy: customerAccountsPrivacy },
  { id: 'audit_logs', privacy: auditLogsPrivacy },
  { id: 'entities', privacy: entitiesPrivacy },
  { id: 'query_index', privacy: queryIndexPrivacy },
  { id: 'data_exit', privacy: dataExitPrivacy },
]

export type SyntheticSeedMarkers = {
  tenantA: {
    tenantId: string
    orgId: string
    operatorUserId: string
    operatorEmail: string
    protectedRoleId: string
    configId: string
    configValue: { retentionHorizonDays: number; isolationTag: string }
    deleteSubject: {
      personId: string
      userId: string
      portalUserId: string
      priorExportRunId: string
      consentId: string
      consentGrantedAt: Date
      consentIp: string
      consentSource: string
      email: string
      marker: string
      addressMarker: string
      customFieldMarker: string
      softDeletedCustomFieldMarker: string
      personActionLogId: string
      userActionLogId: string
    }
    anonymizeSubject: {
      personId: string
      email: string
      marker: string
      addressMarker: string
      sharedDealId: string
      sharedDealTitle: string
      personActionLogId: string
    }
    controlPerson: {
      personId: string
      email: string
      marker: string
      actionLogId: string
    }
  }
  tenantB: {
    tenantId: string
    orgId: string
    operatorUserId: string
    operatorEmail: string
    roleId: string
    configId: string
    configValue: { retentionHorizonDays: number; isolationTag: string }
    controlPersonId: string
    controlPersonEmail: string
    controlMarker: string
    consentId: string
    consentIp: string
    actionLogId: string
  }
}

export type BackupCliRunResult = {
  code: number
  stdout: string
  stderr: string
  json: Record<string, unknown> | null
}

export type ErasureExecutionEvidence = {
  runId: string
  status: string
  mode: PrivacyEraseMode
  policy: PrivacyHardDeletePolicy
  certificateSha256: string
  certificateJson: string
  notCoveredCount: number
  retainedTables: Array<{ table: string; reason: string; disposition?: string }>
}

export type PublicSchemaResidueHit = {
  table: string
  column: string
  marker: string
  count: number
}

export type IsolatedBackupRestoreReplayEvidence = {
  backup: {
    backupId: string
    manifestSha256: string
    encryption: string
    archiveContainsPlaintextPii: boolean
    backupTimestampIso: string
    verifyExitCode: number
    sourceDatabaseName: string
    restoreDatabaseName: string
    sourceDatabaseOid: string
    restoreDatabaseOid: string
    sameDatabaseRefusalCode: string
    restoreQuarantined: boolean
    restorePromotionReady: boolean
  }
  sourceErasures: {
    hardDelete: ErasureExecutionEvidence
    anonymize: ErasureExecutionEvidence
  }
  register: {
    totalEntries: number
    selectedPostBackupCount: number
    selectedEntryIds: string[]
    skippedPreBackupEntryId: string
  }
  preReplayResurrection: {
    deletePersonPresent: boolean
    restoredContactPointCount: number
    deleteUserPresent: boolean
    deletePortalUserPresent: boolean
    deleteConsentIpIntact: boolean
    deleteActionLogUnstripped: boolean
    deleteIndexPresent: boolean
    deleteCustomFieldsCount: number
    priorSubjectExportActive: boolean
    anonymizePersonPreErasureIntact: boolean
    sourceErasureRunsAbsentFromRestore: boolean
  }
  replayedErasures: {
    hardDelete: ErasureExecutionEvidence
    anonymize: ErasureExecutionEvidence
  }
  postReplayVerification: {
    publicSchemaResidueHits: PublicSchemaResidueHit[]
    deletePersonCount: number
    remainingContactPointCount: number
    deleteUserCount: number
    deletePortalUserCount: number
    deleteCustomFieldsCount: number
    deleteEntityIndexCount: number
    priorSubjectExportStatus: string
    priorSubjectExportIdentifierCount: number
    deleteActionLogStripped: boolean
    deleteConsentRetained: boolean
    deleteConsentIpScrubbed: boolean
    deleteConsentSourceScrubbed: boolean
    deleteConsentIntegrityValid: boolean
    anonymizePersonAnonymized: boolean
    anonymizePersonDisplayName: string | null
    anonymizePersonPrimaryEmail: string | null
    anonymizePersonAddressCount: number
    anonymizeActionLogStripped: boolean
    anonymizeEntityIndexContainsPreErasureMarker: boolean
    sharedDealPreserved: boolean
    tenantAControlPersonIntact: boolean
    tenantAOperatorActive: boolean
    tenantAConfigIntact: boolean
    tenantBPersonIntact: boolean
    tenantBConfigIntact: boolean
    tenantBConsentIpIntact: boolean
    tenantBActionLogUnstripped: boolean
    tenantBEntityIndexIntact: boolean
    idempotentReReplayRootTotal: number
    unauthorizedOperatorDenied: boolean
  }
}

async function resolveDockerBinary(): Promise<string> {
  const candidates = [
    process.env.DOCKER_BIN,
    '/usr/local/bin/docker',
    '/opt/homebrew/bin/docker',
    '/usr/bin/docker',
  ].filter((value): value is string => Boolean(value))

  try {
    const { stdout } = await execFile('which', ['docker'], { timeout: 5_000 })
    const found = stdout.trim()
    if (found) candidates.unshift(found)
  } catch {
    // Fall back to explicit path candidates below.
  }

  for (const candidate of candidates) {
    try {
      await execFile(candidate, ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 })
      return candidate
    } catch {
      continue
    }
  }
  throw new Error(
    '[backups-replay-fixture] Docker daemon is unavailable; isolated PostgreSQL backup-restore erasure replay cannot run without Docker.',
  )
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function execBackupCliIsolated(
  argv: string[],
  envOverrides: Record<string, string | undefined>,
): Promise<BackupCliRunResult> {
  const saved = new Map<string, string | undefined>()
  const clearedRemoteStorageKeys = [
    'OM_BACKUP_STORAGE_PROVIDER',
    'OM_BACKUP_STORAGE_PROVIDER_MODULE',
    'OM_BACKUP_S3_BUCKET',
    'OM_BACKUP_S3_ENDPOINT',
    'OM_BACKUP_S3_REGION',
    'OM_BACKUP_S3_ACCESS_KEY_ID',
    'OM_BACKUP_S3_SECRET_ACCESS_KEY',
    'OM_BACKUP_S3_PREFIX',
    'OM_BACKUP_SSH_HOST',
    'OM_BACKUP_AZURE_CONTAINER',
    'OM_BACKUP_GCS_BUCKET',
  ]
  for (const key of [...clearedRemoteStorageKeys, ...Object.keys(envOverrides)]) {
    if (!saved.has(key)) saved.set(key, process.env[key])
  }
  try {
    for (const key of clearedRemoteStorageKeys) {
      delete process.env[key]
    }
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    let stdout = ''
    let stderr = ''
    const code = await runBackupCli(argv, {
      stdout: (chunk) => {
        stdout += chunk
      },
      stderr: (chunk) => {
        stderr += chunk
      },
    })
    let parsed: Record<string, unknown> | null = null
    const trimmed = stdout.trim()
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        parsed = null
      }
    }
    return { code, stdout, stderr, json: parsed }
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function createReplayContainer(em: EntityManager): AwilixContainer {
  const container = createContainer()
  const rbacService = new RbacService(em)
  const actionLogService = new ActionLogService(em)
  const customerUserService = new CustomerUserService(em)
  const customerSessionService = new CustomerSessionService(em)
  const entitiesPrivacyService = createEntitiesPrivacyService(em)

  container.register({
    em: asValue(em),
    rbacService: asValue(rbacService),
    actionLogService: asValue(actionLogService),
    customerUserService: asValue(customerUserService),
    customerSessionService: asValue(customerSessionService),
    authPrivacyHandler: asValue(createAuthPrivacyHandler(em)),
    customersPrivacyHandler: asValue(createCustomersPrivacyHandler(em)),
    customersEmailThreadSummaryPrivacyHandler: asValue(
      createCustomersEmailThreadSummaryPrivacyHandler(em, () => null),
    ),
    customerAccountsPrivacyHandler: asValue(
      createCustomerAccountsPrivacyHandler(em, { customerUserService, customerSessionService }),
    ),
    auditLogsPrivacyHandler: asValue(createAuditLogsPrivacyHandler(actionLogService)),
    commandRecoveryPrivacyHandler: asValue(createCommandRecoveryPrivacyHandler(em)),
    entitiesPrivacyService: asValue(entitiesPrivacyService),
    entitiesPrivacyHandler: asValue(createEntitiesPrivacyHandler(em, entitiesPrivacyService)),
    entitiesCustomRecordsPrivacyHandler: asValue(createEntitiesCustomRecordsPrivacyHandler(em)),
    queryIndexPrivacyHandler: asValue(createQueryIndexPrivacyHandler(em)),
    dataExitPrivacyHandler: asValue(createDataExitPrivacyHandler(em)),
  })
  container.register({
    moduleConfigService: asValue(createModuleConfigService(container as never)),
  })
  return container
}

async function applyCompactSearchTokensMigration(orm: MikroORM): Promise<void> {
  const driver = orm.em.getDriver()
  const connection = orm.em.getConnection()
  const migration = new Migration20261208000000_query_index_compact_search_tokens(driver, orm.config)
  migration.reset()
  await migration.up()
  await connection.transactional(async (tx) => {
    for (const statement of migration.getQueries()) {
      if (typeof statement !== 'string') continue
      await connection.execute(statement, [], 'all', tx)
    }
  })
}

async function seedSyntheticMultiTenantDataset(em: EntityManager): Promise<SyntheticSeedMarkers> {
  const now = new Date()
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const tenantAId = randomUUID()
  const orgAId = randomUUID()
  const tenantBId = randomUUID()
  const orgBId = randomUUID()

  const tenantA = em.create(Tenant, {
    id: tenantAId,
    name: `Replay Tenant A ${suffix}`,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  })
  const orgA = em.create(Organization, {
    id: orgAId,
    tenant: tenantA,
    name: `Replay Org A ${suffix}`,
    isActive: true,
    rootId: orgAId,
    treePath: orgAId,
    depth: 0,
    ancestorIds: [],
    childIds: [],
    descendantIds: [],
    logoPreserveAspectRatio: true,
    createdAt: now,
    updatedAt: now,
  })

  const tenantB = em.create(Tenant, {
    id: tenantBId,
    name: `Replay Tenant B ${suffix}`,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  })
  const orgB = em.create(Organization, {
    id: orgBId,
    tenant: tenantB,
    name: `Replay Org B ${suffix}`,
    isActive: true,
    rootId: orgBId,
    treePath: orgBId,
    depth: 0,
    ancestorIds: [],
    childIds: [],
    descendantIds: [],
    logoPreserveAspectRatio: true,
    createdAt: now,
    updatedAt: now,
  })

  // Tenant A & B independent tenant configuration controls
  const configAValue = { retentionHorizonDays: 35, isolationTag: `TENANT_A_CONTROL_${suffix}` }
  const configBValue = { retentionHorizonDays: 90, isolationTag: `TENANT_B_CONTROL_${suffix}` }
  const configA = em.create(ModuleConfig, {
    id: randomUUID(),
    moduleId: 'backups',
    name: 'gdpr_replay_control',
    valueJson: configAValue,
    tenantId: tenantAId,
    organizationId: orgAId,
  })
  const configB = em.create(ModuleConfig, {
    id: randomUUID(),
    moduleId: 'backups',
    name: 'gdpr_replay_control',
    valueJson: configBValue,
    tenantId: tenantBId,
    organizationId: orgBId,
  })

  // Tenant A authorized superadmin operator (protected role floor minActiveHolders=1)
  const operatorAEmail = `operator.a.${suffix}@example.test`
  const operatorA = em.create(User, {
    id: randomUUID(),
    tenantId: tenantAId,
    organizationId: orgAId,
    email: operatorAEmail,
    emailHash: hashForLookup(operatorAEmail),
    name: `Operator A ${suffix}`,
    isConfirmed: true,
    kind: 'human',
    createdAt: now,
  })
  const roleA = em.create(Role, {
    id: randomUUID(),
    tenantId: tenantAId,
    name: `superadmin-${suffix}`,
    minActiveHolders: 1,
    createdAt: now,
  })
  const roleAclA = em.create(RoleAcl, {
    id: randomUUID(),
    role: roleA,
    tenantId: tenantAId,
    isSuperAdmin: false,
    featuresJson: ['data_exit.*'],
    organizationsJson: [orgAId],
    createdAt: now,
  })
  const operatorARole = em.create(UserRole, { id: randomUUID(), user: operatorA, role: roleA, createdAt: now })

  // Tenant B independent operator and tenant-scoped role (must be denied access to Tenant A)
  const operatorBEmail = `operator.b.${suffix}@example.test`
  const operatorB = em.create(User, {
    id: randomUUID(),
    tenantId: tenantBId,
    organizationId: orgBId,
    email: operatorBEmail,
    emailHash: hashForLookup(operatorBEmail),
    name: `Operator B ${suffix}`,
    isConfirmed: true,
    kind: 'human',
    createdAt: now,
  })
  const roleB = em.create(Role, {
    id: randomUUID(),
    tenantId: tenantBId,
    name: `tenant-b-admin-${suffix}`,
    minActiveHolders: 1,
    createdAt: now,
  })
  const roleAclB = em.create(RoleAcl, {
    id: randomUUID(),
    role: roleB,
    tenantId: tenantBId,
    isSuperAdmin: false,
    featuresJson: ['data_exit.*'],
    organizationsJson: [orgBId],
    createdAt: now,
  })
  const operatorBRole = em.create(UserRole, { id: randomUUID(), user: operatorB, role: roleB, createdAt: now })

  // Subject 1 (Tenant A): Hard-delete target across CRM person + staff user + portal user + Art. 7(1) consent + custom fields + audit + index + prior subject export
  const delMarker = `ERASE_DEL_${suffix}`
  const delEmail = `erase.del.${suffix}@example.test`
  const delAddressMarker = `ADDR_DEL_${suffix}`
  const delCfMarker = `CF_LIVE_DEL_${suffix}`
  const delSoftCfMarker = `CF_SOFT_DEL_${suffix}`
  const delConsentIp = `198.51.100.${(parseInt(suffix.slice(0, 2), 16) % 200) + 10}`
  const delConsentSource = `onboarding-source-${suffix}`
  const delConsentGrantedAt = new Date('2026-12-01T09:30:00.000Z')

  const delUserId = randomUUID()
  const delUser = em.create(User, {
    id: delUserId,
    tenantId: tenantAId,
    organizationId: orgAId,
    email: delEmail,
    emailHash: hashForLookup(delEmail),
    name: `Delete Staff ${delMarker}`,
    isConfirmed: true,
    kind: 'human',
    createdAt: now,
  })
  const delUserSession = em.create(Session, {
    id: randomUUID(),
    user: delUser,
    token: `sess-del-${suffix}`,
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: now,
  })
  const delUserReset = em.create(PasswordReset, {
    id: randomUUID(),
    user: delUser,
    token: `reset-del-${suffix}`,
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: now,
  })
  const delUserAcl = em.create(UserAcl, {
    id: randomUUID(),
    user: delUser,
    tenantId: tenantAId,
    featuresJson: ['customers.people.view'],
    isSuperAdmin: false,
    organizationsJson: [orgAId],
    createdAt: now,
  })
  const delConsentId = randomUUID()
  const delConsent = em.create(UserConsent, {
    id: delConsentId,
    userId: delUserId,
    tenantId: tenantAId,
    organizationId: orgAId,
    consentType: 'terms',
    isGranted: true,
    grantedAt: delConsentGrantedAt,
    withdrawnAt: null,
    ipAddress: delConsentIp,
    source: delConsentSource,
    integrityHash: computeConsentIntegrityHash({
      userId: delUserId,
      consentType: 'terms',
      isGranted: true,
      grantedAt: delConsentGrantedAt,
      withdrawnAt: null,
      ipAddress: delConsentIp,
      source: delConsentSource,
    }),
    createdAt: now,
  })

  const delPersonId = randomUUID()
  const delPerson = em.create(CustomerEntity, {
    id: delPersonId,
    organizationId: orgAId,
    tenantId: tenantAId,
    kind: 'person',
    displayName: `Delete Person ${delMarker}`,
    primaryEmail: delEmail,
    primaryEmailHash: hashForLookup(delEmail),
    primaryPhone: '+48500111222',
    isActive: true,
  })
  const delPersonProfile = em.create(CustomerPersonProfile, {
    id: randomUUID(),
    organizationId: orgAId,
    tenantId: tenantAId,
    entity: delPerson,
    firstName: 'Delete',
    lastName: delMarker,
  })
  const delAddress = em.create(CustomerAddress, {
    id: randomUUID(),
    organizationId: orgAId,
    tenantId: tenantAId,
    entity: delPerson,
    addressLine1: delAddressMarker,
    isPrimary: true,
  })
  const delContact = em.create(CustomerContactPoint, {
    id: randomUUID(), entity: delPerson, organizationId: orgAId, tenantId: tenantAId,
    kind: 'email', value: delEmail, normalizedValue: delEmail, isPrimary: true,
  })
  const delComment = em.create(CustomerComment, {
    id: randomUUID(),
    organizationId: orgAId,
    tenantId: tenantAId,
    entity: delPerson,
    body: `Private note ${delMarker}`,
  })

  const delPortalUserId = randomUUID()
  const delPortalUser = em.create(CustomerUser, {
    id: delPortalUserId,
    tenantId: tenantAId,
    organizationId: orgAId,
    email: delEmail,
    emailHash: hashForLookup(delEmail),
    displayName: `Portal ${delMarker}`,
    personEntityId: delPersonId,
    isActive: true,
    failedLoginAttempts: 0,
    emailVerifiedAt: now,
    createdAt: now,
  })
  const delPortalSession = em.create(CustomerUserSession, {
    id: randomUUID(),
    user: delPortalUser,
    tokenHash: createHash('sha256').update(`portal-sess-${suffix}`).digest('hex'),
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: now,
  })

  const cfDef = em.create(CustomFieldDef, {
    id: randomUUID(),
    entityId: 'customers:customer_entity',
    key: `replay_note_${suffix}`,
    kind: 'text',
    organizationId: orgAId,
    tenantId: tenantAId,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  })
  const cfLive = em.create(CustomFieldValue, {
    id: randomUUID(),
    entityId: 'customers:customer_entity',
    recordId: delPersonId,
    organizationId: orgAId,
    tenantId: tenantAId,
    fieldKey: cfDef.key,
    valueText: delCfMarker,
    createdAt: now,
  })
  const cfSoftDeleted = em.create(CustomFieldValue, {
    id: randomUUID(),
    entityId: 'customers:customer_entity',
    recordId: delPersonId,
    organizationId: orgAId,
    tenantId: tenantAId,
    fieldKey: cfDef.key,
    valueText: delSoftCfMarker,
    createdAt: now,
    deletedAt: new Date('2026-12-05T10:00:00.000Z'),
  })

  const delPersonActionLogId = randomUUID()
  const delPersonActionLog = em.create(ActionLog, {
    id: delPersonActionLogId,
    tenantId: tenantAId,
    organizationId: orgAId,
    actorUserId: operatorA.id,
    commandId: 'customers.people.create',
    actionLabel: 'Create person',
    resourceKind: 'customers:customer_entity',
    resourceId: delPersonId,
    executionState: 'done',
    snapshotBefore: null,
    snapshotAfter: { displayName: `Delete Person ${delMarker}`, primaryEmail: delEmail },
    commandPayload: { firstName: 'Delete', lastName: delMarker, primaryEmail: delEmail },
    changesJson: null,
    contextJson: null,
    strippedAt: null,
    createdAt: now,
    updatedAt: now,
  })
  const delUserActionLogId = randomUUID()
  const delUserActionLog = em.create(ActionLog, {
    id: delUserActionLogId,
    tenantId: tenantAId,
    organizationId: orgAId,
    actorUserId: operatorA.id,
    commandId: 'auth.users.create',
    actionLabel: 'Create user',
    resourceKind: 'auth:user',
    resourceId: delUserId,
    executionState: 'done',
    snapshotBefore: null,
    snapshotAfter: { email: delEmail, name: `Delete Staff ${delMarker}` },
    commandPayload: { email: delEmail },
    changesJson: null,
    contextJson: null,
    strippedAt: null,
    createdAt: now,
    updatedAt: now,
  })

  const delEntityIndex = em.create(
    EntityIndexRow,
    {
      id: randomUUID(),
      entityType: 'customers:customer_entity',
      entityId: delPersonId,
      tenantId: tenantAId,
      organizationId: orgAId,
      doc: { display_name: `Delete Person ${delMarker}`, primary_email: delEmail },
      indexVersion: 1,
      createdAt: now,
      updatedAt: now,
    },
    { partial: true },
  )

  // Prior subject export run containing raw lookup identifiers (must be purged/scrubbed on replay)
  const priorExportRunId = randomUUID()
  const priorExportRun = em.create(DataExitRun, {
    id: priorExportRunId,
    tenantId: tenantAId,
    organizationId: orgAId,
    kind: 'subject',
    status: 'completed',
    mode: 'plain',
    includeFiles: false,
    partSizeBytes: '1048576',
    requestedByUserId: operatorA.id,
    subjectKeys: [`subject:customers:person:${delPersonId}`],
    subjectRequest: {
      subjects: [{ kind: 'customers:person', id: delPersonId, maskedLabel: `D*** ${delMarker}` }],
      identifiers: [{ kind: 'email', value: delEmail }],
    },
    totals: { records: 1, files: 0, bytes: 128, parts: 0 },
    finishedAt: new Date('2026-12-02T08:00:00.000Z'),
  })

  // Subject 2 (Tenant A): Anonymize target with a shared deal linking untouched Control Person A
  const anonMarker = `ERASE_ANON_${suffix}`
  const anonEmail = `erase.anon.${suffix}@example.test`
  const anonAddressMarker = `ADDR_ANON_${suffix}`
  const anonPersonId = randomUUID()
  const anonPerson = em.create(CustomerEntity, {
    id: anonPersonId,
    organizationId: orgAId,
    tenantId: tenantAId,
    kind: 'person',
    displayName: `Anon Person ${anonMarker}`,
    primaryEmail: anonEmail,
    primaryEmailHash: hashForLookup(anonEmail),
    isActive: true,
  })
  const anonPersonProfile = em.create(CustomerPersonProfile, {
    id: randomUUID(),
    organizationId: orgAId,
    tenantId: tenantAId,
    entity: anonPerson,
    firstName: 'Anon',
    lastName: anonMarker,
  })
  const anonAddress = em.create(CustomerAddress, {
    id: randomUUID(),
    organizationId: orgAId,
    tenantId: tenantAId,
    entity: anonPerson,
    addressLine1: anonAddressMarker,
    isPrimary: true,
  })
  const anonContact = em.create(CustomerContactPoint, {
    id: randomUUID(), entity: anonPerson, organizationId: orgAId, tenantId: tenantAId,
    kind: 'email', value: anonEmail, normalizedValue: anonEmail, isPrimary: true,
  })
  const anonActionLogId = randomUUID()
  const anonActionLog = em.create(ActionLog, {
    id: anonActionLogId,
    tenantId: tenantAId,
    organizationId: orgAId,
    actorUserId: operatorA.id,
    commandId: 'customers.people.create',
    actionLabel: 'Create person',
    resourceKind: 'customers:customer_entity',
    resourceId: anonPersonId,
    executionState: 'done',
    snapshotBefore: null,
    snapshotAfter: { displayName: `Anon Person ${anonMarker}`, primaryEmail: anonEmail },
    commandPayload: { primaryEmail: anonEmail },
    changesJson: null,
    contextJson: null,
    strippedAt: null,
    createdAt: now,
    updatedAt: now,
  })
  const anonEntityIndex = em.create(
    EntityIndexRow,
    {
      id: randomUUID(),
      entityType: 'customers:customer_entity',
      entityId: anonPersonId,
      tenantId: tenantAId,
      organizationId: orgAId,
      doc: { display_name: `Anon Person ${anonMarker}`, primary_email: anonEmail },
      indexVersion: 1,
      createdAt: now,
      updatedAt: now,
    },
    { partial: true },
  )

  // Untouched sibling Control Person A (shares deal with Subject 2)
  const controlAMarker = `CTRL_A_${suffix}`
  const controlAEmail = `control.a.${suffix}@example.test`
  const controlAPersonId = randomUUID()
  const controlAPerson = em.create(CustomerEntity, {
    id: controlAPersonId,
    organizationId: orgAId,
    tenantId: tenantAId,
    kind: 'person',
    displayName: `Control A ${controlAMarker}`,
    primaryEmail: controlAEmail,
    primaryEmailHash: hashForLookup(controlAEmail),
    isActive: true,
  })
  const controlAProfile = em.create(CustomerPersonProfile, {
    id: randomUUID(),
    organizationId: orgAId,
    tenantId: tenantAId,
    entity: controlAPerson,
    firstName: 'ControlA',
    lastName: controlAMarker,
  })
  const controlAActionLogId = randomUUID()
  const controlAActionLog = em.create(ActionLog, {
    id: controlAActionLogId,
    tenantId: tenantAId,
    organizationId: orgAId,
    actorUserId: operatorA.id,
    commandId: 'customers.people.create',
    actionLabel: 'Create control person',
    resourceKind: 'customers:customer_entity',
    resourceId: controlAPersonId,
    executionState: 'done',
    snapshotBefore: null,
    snapshotAfter: { displayName: `Control A ${controlAMarker}`, primaryEmail: controlAEmail },
    commandPayload: null,
    changesJson: null,
    contextJson: null,
    strippedAt: null,
    createdAt: now,
    updatedAt: now,
  })

  const sharedDealId = randomUUID()
  const sharedDealTitle = `Shared Enterprise Deal ${suffix}`
  const sharedDeal = em.create(CustomerDeal, {
    id: sharedDealId,
    organizationId: orgAId,
    tenantId: tenantAId,
    title: sharedDealTitle,
    status: 'open',
  })
  const sharedDealAnonLink = em.create(CustomerDealPersonLink, {
    id: randomUUID(),
    deal: sharedDeal,
    person: anonPerson,
  })
  const sharedDealControlLink = em.create(CustomerDealPersonLink, {
    id: randomUUID(),
    deal: sharedDeal,
    person: controlAPerson,
  })

  // Independent Tenant B records (must survive untouched)
  const controlBMarker = `CTRL_B_${suffix}`
  const controlBEmail = `control.b.${suffix}@example.test`
  const controlBPersonId = randomUUID()
  const controlBPerson = em.create(CustomerEntity, {
    id: controlBPersonId,
    organizationId: orgBId,
    tenantId: tenantBId,
    kind: 'person',
    displayName: `Control B ${controlBMarker}`,
    primaryEmail: controlBEmail,
    primaryEmailHash: hashForLookup(controlBEmail),
    isActive: true,
  })
  const controlBProfile = em.create(CustomerPersonProfile, {
    id: randomUUID(),
    organizationId: orgBId,
    tenantId: tenantBId,
    entity: controlBPerson,
    firstName: 'ControlB',
    lastName: controlBMarker,
  })
  const tenantBConsentIp = '203.0.113.77'
  const tenantBConsentGrantedAt = new Date('2026-12-01T11:00:00.000Z')
  const tenantBConsentId = randomUUID()
  const tenantBConsent = em.create(UserConsent, {
    id: tenantBConsentId,
    userId: operatorB.id,
    tenantId: tenantBId,
    organizationId: orgBId,
    consentType: 'terms',
    isGranted: true,
    grantedAt: tenantBConsentGrantedAt,
    withdrawnAt: null,
    ipAddress: tenantBConsentIp,
    source: 'tenant-b-onboarding',
    integrityHash: computeConsentIntegrityHash({
      userId: operatorB.id,
      consentType: 'terms',
      isGranted: true,
      grantedAt: tenantBConsentGrantedAt,
      withdrawnAt: null,
      ipAddress: tenantBConsentIp,
      source: 'tenant-b-onboarding',
    }),
    createdAt: now,
  })
  const tenantBActionLogId = randomUUID()
  const tenantBActionLog = em.create(ActionLog, {
    id: tenantBActionLogId,
    tenantId: tenantBId,
    organizationId: orgBId,
    actorUserId: operatorB.id,
    commandId: 'customers.people.create',
    actionLabel: 'Create tenant B person',
    resourceKind: 'customers:customer_entity',
    resourceId: controlBPersonId,
    executionState: 'done',
    snapshotBefore: null,
    snapshotAfter: { displayName: `Control B ${controlBMarker}`, primaryEmail: controlBEmail },
    commandPayload: null,
    changesJson: null,
    contextJson: null,
    strippedAt: null,
    createdAt: now,
    updatedAt: now,
  })
  const tenantBEntityIndex = em.create(
    EntityIndexRow,
    {
      id: randomUUID(),
      entityType: 'customers:customer_entity',
      entityId: controlBPersonId,
      tenantId: tenantBId,
      organizationId: orgBId,
      doc: { display_name: `Control B ${controlBMarker}`, primary_email: controlBEmail },
      indexVersion: 1,
      createdAt: now,
      updatedAt: now,
    },
    { partial: true },
  )

  em.persist([
    tenantA,
    orgA,
    tenantB,
    orgB,
    configA,
    configB,
    operatorA,
    roleA,
    roleAclA,
    operatorARole,
    operatorB,
    roleB,
    roleAclB,
    operatorBRole,
    delUser,
    delUserSession,
    delUserReset,
    delUserAcl,
    delConsent,
    delPerson,
    delPersonProfile,
    delAddress,
    delContact,
    delComment,
    delPortalUser,
    delPortalSession,
    cfDef,
    cfLive,
    cfSoftDeleted,
    delPersonActionLog,
    delUserActionLog,
    delEntityIndex,
    priorExportRun,
    anonPerson,
    anonPersonProfile,
    anonAddress,
    anonContact,
    anonActionLog,
    anonEntityIndex,
    controlAPerson,
    controlAProfile,
    controlAActionLog,
    sharedDeal,
    sharedDealAnonLink,
    sharedDealControlLink,
    controlBPerson,
    controlBProfile,
    tenantBConsent,
    tenantBActionLog,
    tenantBEntityIndex,
  ])
  await em.flush()

  return {
    tenantA: {
      tenantId: tenantAId,
      orgId: orgAId,
      operatorUserId: operatorA.id,
      operatorEmail: operatorAEmail,
      protectedRoleId: roleA.id,
      configId: configA.id,
      configValue: configAValue,
      deleteSubject: {
        personId: delPersonId,
        userId: delUserId,
        portalUserId: delPortalUserId,
        priorExportRunId,
        consentId: delConsentId,
        consentGrantedAt: delConsentGrantedAt,
        consentIp: delConsentIp,
        consentSource: delConsentSource,
        email: delEmail,
        marker: delMarker,
        addressMarker: delAddressMarker,
        customFieldMarker: delCfMarker,
        softDeletedCustomFieldMarker: delSoftCfMarker,
        personActionLogId: delPersonActionLogId,
        userActionLogId: delUserActionLogId,
      },
      anonymizeSubject: {
        personId: anonPersonId,
        email: anonEmail,
        marker: anonMarker,
        addressMarker: anonAddressMarker,
        sharedDealId,
        sharedDealTitle,
        personActionLogId: anonActionLogId,
      },
      controlPerson: {
        personId: controlAPersonId,
        email: controlAEmail,
        marker: controlAMarker,
        actionLogId: controlAActionLogId,
      },
    },
    tenantB: {
      tenantId: tenantBId,
      orgId: orgBId,
      operatorUserId: operatorB.id,
      operatorEmail: operatorBEmail,
      roleId: roleB.id,
      configId: configB.id,
      configValue: configBValue,
      controlPersonId: controlBPersonId,
      controlPersonEmail: controlBEmail,
      controlMarker: controlBMarker,
      consentId: tenantBConsentId,
      consentIp: tenantBConsentIp,
      actionLogId: tenantBActionLogId,
    },
  }
}

async function runDataExitErasureOperation(
  orm: MikroORM,
  planSecret: string,
  input: {
    tenantId: string
    organizationId: string | null
    actorUserId: string
    mode: PrivacyEraseMode
    hardDeletePolicy: PrivacyHardDeletePolicy
    subjects: PrivacySubject[]
    verifiedIdentifiers: PrivacyIdentifier[]
    reasonCode?: 'dsr_art17_request' | 'retention_review' | 'account_closure' | 'duplicate_cleanup' | 'other'
    ticketRef?: string | null
  },
): Promise<ErasureExecutionEvidence> {
  const em = orm.em.fork()
  const container = createReplayContainer(em)
  try {
    // Enforce the exact same CLI operator authorization path as `mercato data_exit subject-erase`.
    await authorizeCliOperator(container, {
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      requiredFeatures: requiredFeaturesForErasureMode(input.mode, input.hardDeletePolicy),
    })

    const service = createDataExitSubjectErasureService({
      container,
      em,
      enqueue: async () => undefined,
      secret: planSecret,
    })
    const operator = {
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      via: 'cli' as const,
    }
    const target = {
      subjects: input.subjects,
      ...(input.verifiedIdentifiers.length > 0 ? { verifiedIdentifiers: input.verifiedIdentifiers } : {}),
    }

    const preview = await service.previewErasure(operator, {
      mode: input.mode,
      hardDeletePolicy: input.hardDeletePolicy,
      target,
    })
    if (!preview.canApply || preview.notCovered.length > 0 || preview.blockers.length > 0) {
      throw new Error(
        `[backups-replay-fixture] Data Exit erasure preview refused apply: canApply=${String(preview.canApply)} notCovered=${JSON.stringify(preview.notCovered)} blockers=${JSON.stringify(preview.blockers)}`,
      )
    }

    const submitted = await service.submitErasure(operator, {
      mode: input.mode,
      hardDeletePolicy: input.hardDeletePolicy,
      target,
      planHash: preview.planHash,
      confirmationText: preview.confirmationPhrase,
      reasonCode: input.reasonCode ?? 'dsr_art17_request',
      ...(input.ticketRef ? { ticketRef: input.ticketRef } : {}),
    })
    if (submitted.status !== 'queued') {
      throw new Error(`[backups-replay-fixture] Expected queued erasure run, received ${submitted.status}`)
    }

    const workerDeps = createRunWorkerDeps(container, createRunLifecycleHooks(container))
    const outcome = await processDataExitRun(submitted.runId, workerDeps)
    if (outcome.outcome !== 'completed') {
      throw new Error(`[backups-replay-fixture] Data Exit erasure run ${submitted.runId} ended as ${outcome.outcome}`)
    }

    const finished = await orm.em.fork().findOneOrFail(DataExitRun, { id: submitted.runId })
    const cert = service.getCertificate(finished)
    if (!cert.ok) {
      throw new Error(`[backups-replay-fixture] Erasure certificate unavailable (${cert.code})`)
    }

    const retainedTables = cert.report.classes.flatMap((entry) =>
      entry.retained.map((retained) => ({
        table: retained.table,
        reason: retained.reason,
        ...(retained.disposition ? { disposition: retained.disposition } : {}),
      })),
    )

    return {
      runId: submitted.runId,
      status: finished.status,
      mode: input.mode,
      policy: input.hardDeletePolicy,
      certificateSha256: cert.sha256,
      certificateJson: JSON.stringify(cert.report),
      notCoveredCount: cert.report.notCovered.length,
      retainedTables,
    }
  } finally {
    await container.dispose()
  }
}

export async function scanPublicSchemaForMarkers(
  client: Client,
  markers: readonly string[],
): Promise<PublicSchemaResidueHit[]> {
  const columns = await client.query<{ table_name: string; column_name: string }>(
    `select c.table_name, c.column_name
       from information_schema.columns c
       join information_schema.tables t
         on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'public'
        and t.table_type = 'BASE TABLE'
        and c.data_type in ('text', 'character varying', 'character', 'json', 'jsonb')
      order by c.table_name, c.column_name`,
  )
  const hits: PublicSchemaResidueHit[] = []
  for (const { table_name: tableName, column_name: columnName } of columns.rows) {
    const quotedTable = `"public"."${tableName.replaceAll('"', '""')}"`
    const quotedColumn = `"${columnName.replaceAll('"', '""')}"`
    for (const marker of markers) {
      const result = await client.query<{ count: number }>(
        `select count(*)::int as count from ${quotedTable} where ${quotedColumn}::text ilike $1`,
        [`%${marker}%`],
      )
      const count = result.rows[0]?.count ?? 0
      if (count > 0) {
        hits.push({ table: tableName, column: columnName, marker, count })
      }
    }
  }
  return hits
}

export async function runIsolatedBackupRestoreErasureReplayVerification(): Promise<IsolatedBackupRestoreReplayEvidence> {
  const dockerBinary = await resolveDockerBinary()
  const rawFixtureDir = await mkdtemp(join(tmpdir(), 'om-backup-erasure-replay-'))
  await chmod(rawFixtureDir, 0o700)
  const fixtureDir = await realpath(rawFixtureDir)
  const archiveDir = join(fixtureDir, 'archive')
  const workspaceDir = join(fixtureDir, 'workspace')
  const binDir = join(fixtureDir, 'bin')
  const registerDir = join(fixtureDir, 'external-erasure-register')
  await mkdir(archiveDir, { mode: 0o700 })
  await mkdir(workspaceDir, { mode: 0o700 })
  await mkdir(binDir, { mode: 0o700 })
  await mkdir(registerDir, { mode: 0o700 })

  const previousModules = tryGetModules()
  const previousEntityIds = getEntityIds(false)
  const savedEnv = new Map<string, string | undefined>()
  const fixtureEnvKeys = [
    'TENANT_DATA_ENCRYPTION',
    'TENANT_DATA_ENCRYPTION_KEY',
    'CONSENT_INTEGRITY_SECRET',
    'OM_DATA_EXIT_CLI_REQUIRE_ACTOR',
    'OM_DISABLE_EMAIL_DELIVERY',
  ]
  for (const key of fixtureEnvKeys) savedEnv.set(key, process.env[key])

  const fixtureEncryptionKey = randomBytes(32).toString('hex')
  const fixtureConsentSecret = randomBytes(32).toString('hex')
  const fixturePlanSecret = randomBytes(32).toString('hex')
  const pgPassword = randomBytes(24).toString('hex')
  const pgUser = 'backup_replay_fixture'
  const dbSuffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const sourceDbName = `om_replay_${dbSuffix}_source`
  const restoreDbName = `om_replay_${dbSuffix}_restore`

  let containerId: string | null = null
  let adminClient: Client | null = null
  let sourceOrm: MikroORM | null = null
  let restoreOrm: MikroORM | null = null
  let restoreClient: Client | null = null

  try {
    // Fixture-only cryptographic keys and isolated recovery guardrails (no outbound delivery)
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    process.env.TENANT_DATA_ENCRYPTION_KEY = fixtureEncryptionKey
    process.env.CONSENT_INTEGRITY_SECRET = fixtureConsentSecret
    process.env.OM_DATA_EXIT_CLI_REQUIRE_ACTOR = 'true'
    process.env.OM_DISABLE_EMAIL_DELIVERY = 'true'

    registerModules(REPLAY_FIXTURE_MODULES)
    registerEntityIds(REPLAY_FIXTURE_ENTITY_IDS)

    // Generate fixture-only age keys for backup archives AND separate age keys for the external erasure register
    const backupIdentity = await generateX25519Identity()
    const backupRecipient = await identityToRecipient(backupIdentity)
    const backupIdentityFile = join(fixtureDir, 'backup.identity')
    const backupRecipientsFile = join(fixtureDir, 'backup.recipients')
    await writeFile(backupIdentityFile, `${backupIdentity}\n`, { mode: 0o600 })
    await writeFile(backupRecipientsFile, `${backupRecipient}\n`, { mode: 0o600 })

    const registerIdentity = await generateX25519Identity()
    const registerRecipient = await identityToRecipient(registerIdentity)
    const registerPath = join(registerDir, 'erasure-replay-register.age')

    // Start brand-new disposable PostgreSQL 16 container bound only to loopback with bind-mounted workspace
    const { stdout: startedId } = await execFile(
      dockerBinary,
      [
        'run',
        '--rm',
        '--detach',
        '--env',
        `POSTGRES_USER=${pgUser}`,
        '--env',
        `POSTGRES_PASSWORD=${pgPassword}`,
        '--env',
        'POSTGRES_DB=postgres',
        '--publish',
        '127.0.0.1::5432',
        '--volume',
        `${workspaceDir}:${workspaceDir}`,
        'postgres:16',
        '-c',
        'fsync=off',
        '-c',
        'synchronous_commit=off',
        '-c',
        'full_page_writes=off',
      ],
      { timeout: 60_000 },
    )
    containerId = startedId.trim()
    if (!containerId) {
      throw new Error('[backups-replay-fixture] Disposable PostgreSQL container failed to return an ID')
    }

    const { stdout: portMapping } = await execFile(dockerBinary, ['port', containerId, '5432/tcp'], {
      timeout: 10_000,
    })
    const hostPort = Number(portMapping.trim().split(':').pop())
    if (!Number.isInteger(hostPort) || hostPort < 1) {
      throw new Error(`[backups-replay-fixture] Unexpected PostgreSQL host port mapping: ${portMapping}`)
    }

    // Wait for Postgres readiness inside container
    let ready = false
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        await execFile(
          dockerBinary,
          ['exec', containerId, 'pg_isready', '-h', '127.0.0.1', '-U', pgUser, '-d', 'postgres'],
          { timeout: 5_000 },
        )
        ready = true
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    if (!ready) {
      throw new Error('[backups-replay-fixture] Disposable PostgreSQL container did not become ready in time')
    }

    // Create two completely fresh, empty databases from template0 (never touching any existing DB)
    adminClient = new Client({
      host: '127.0.0.1',
      port: hostPort,
      user: pgUser,
      password: pgPassword,
      database: 'postgres',
      ssl: false,
    })
    await adminClient.connect()
    await adminClient.query(`CREATE DATABASE "${sourceDbName}" TEMPLATE template0 ENCODING 'UTF8'`)
    await adminClient.query(`CREATE DATABASE "${restoreDbName}" TEMPLATE template0 ENCODING 'UTF8'`)

    const oidQuery = await adminClient.query<{ datname: string; oid: string }>(
      `SELECT datname, oid::text AS oid FROM pg_database WHERE datname IN ($1, $2)`,
      [sourceDbName, restoreDbName],
    )
    const sourceDatabaseOid = oidQuery.rows.find((row) => row.datname === sourceDbName)?.oid ?? ''
    const restoreDatabaseOid = oidQuery.rows.find((row) => row.datname === restoreDbName)?.oid ?? ''
    if (!sourceDatabaseOid || !restoreDatabaseOid || sourceDatabaseOid === restoreDatabaseOid) {
      throw new Error('[backups-replay-fixture] Source and restore databases must have distinct OIDs')
    }

    // Write private host + container pg_service.conf and pgpass files
    const serviceText = (port: number) =>
      [
        '[source]',
        'host=127.0.0.1',
        `port=${port}`,
        `dbname=${sourceDbName}`,
        `user=${pgUser}`,
        'sslmode=disable',
        '[restore]',
        'host=127.0.0.1',
        `port=${port}`,
        `dbname=${restoreDbName}`,
        `user=${pgUser}`,
        'sslmode=disable',
        '',
      ].join('\n')
    const passwordText = (port: number) =>
      [
        `127.0.0.1:${port}:${sourceDbName}:${pgUser}:${pgPassword}`,
        `127.0.0.1:${port}:${restoreDbName}:${pgUser}:${pgPassword}`,
        '',
      ].join('\n')

    const hostServiceFile = join(fixtureDir, 'pg_service.conf')
    const hostPasswordFile = join(fixtureDir, 'pgpass')
    await writeFile(hostServiceFile, serviceText(hostPort), { mode: 0o600 })
    await writeFile(hostPasswordFile, passwordText(hostPort), { mode: 0o600 })

    // Place private service/password files inside the container for pg_dump/pg_restore/psql
    await execFile(
      dockerBinary,
      [
        'exec',
        containerId,
        'sh',
        '-c',
        `umask 077; printf %s ${shellSingleQuote(serviceText(5432))} > /tmp/om-replay-service; printf %s ${shellSingleQuote(passwordText(5432))} > /tmp/om-replay-password`,
      ],
      { timeout: 10_000 },
    )

    for (const command of ['pg_dump', 'pg_restore', 'psql'] as const) {
      const wrapperPath = join(binDir, command)
      const script = [
        '#!/bin/sh',
        `exec ${shellSingleQuote(dockerBinary)} exec -i -e PGSERVICEFILE=/tmp/om-replay-service -e PGPASSFILE=/tmp/om-replay-password -e PGOPTIONS -e PGCONNECT_TIMEOUT -e LC_ALL -e TZ ${shellSingleQuote(containerId)} ${command} "$@"`,
        '',
      ].join('\n')
      await writeFile(wrapperPath, script, { mode: 0o700 })
    }

    // Initialize real MikroORM schema on disposable source_db and seed synthetic multi-tenant data
    const sourceUrl = `postgresql://${pgUser}:${pgPassword}@127.0.0.1:${hostPort}/${sourceDbName}`
    sourceOrm = await MikroORM.init({
      clientUrl: sourceUrl,
      entities: REPLAY_FIXTURE_ENTITIES,
      metadataProvider: ReflectMetadataProvider,
    })
    await sourceOrm.schema.create()
    await applyCompactSearchTokensMigration(sourceOrm)
    const seeded = await seedSyntheticMultiTenantDataset(sourceOrm.em.fork())

    // Step 1: Capture pre-erasure encrypted backup at timestamp T using REAL runBackupCli entry point
    const backupEnv = {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
      OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED: 'true',
      OM_BACKUP_RESERVE_BYTES: '0',
      PGSERVICEFILE: hostServiceFile,
      PGPASSFILE: hostPasswordFile,
    }

    const createRes = await execBackupCliIsolated(
      [
        'create',
        '--source-service',
        'source',
        '--output',
        archiveDir,
        '--workspace',
        workspaceDir,
        '--recipients-file',
        backupRecipientsFile,
        '--binaries-dir',
        binDir,
        '--progress',
        'none',
        '--json',
      ],
      backupEnv,
    )
    if (createRes.code !== 0 || !createRes.json) {
      throw new Error(
        `[backups-replay-fixture] Real backup create failed (code=${createRes.code}): stdout=${createRes.stdout} stderr=${createRes.stderr}`,
      )
    }
    const backupId = String(createRes.json.backupId ?? '')
    const artifactPath = String(createRes.json.artifactPath ?? '')
    const manifestSha256 = String(createRes.json.manifestSha256 ?? '')
    const encryption = String(createRes.json.encryption ?? '')
    if (!backupId || !artifactPath || !manifestSha256) {
      throw new Error(`[backups-replay-fixture] Incomplete backup create output: ${createRes.stdout}`)
    }

    const verifyRes = await execBackupCliIsolated(
      [
        'verify',
        '--artifact',
        artifactPath,
        '--trusted-manifest-sha256',
        manifestSha256,
        '--identity-file',
        backupIdentityFile,
        '--workspace',
        workspaceDir,
        '--binaries-dir',
        binDir,
        '--progress',
        'none',
        '--json',
      ],
      backupEnv,
    )
    if (verifyRes.code !== 0) {
      throw new Error(
        `[backups-replay-fixture] Real backup verify failed (code=${verifyRes.code}): stdout=${verifyRes.stdout} stderr=${verifyRes.stderr}`,
      )
    }

    // Confirm backup archive files on disk contain zero plaintext pre-erasure PII
    const archiveMarkers = [
      seeded.tenantA.deleteSubject.marker,
      seeded.tenantA.deleteSubject.email,
      seeded.tenantA.anonymizeSubject.marker,
      seeded.tenantA.anonymizeSubject.email,
    ]
    let archiveContainsPlaintextPii = false
    const scanArchiveDir = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          await scanArchiveDir(fullPath)
          continue
        }
        if (!entry.isFile()) continue
        const content = await readFile(fullPath, 'utf8').catch(() => '')
        if (archiveMarkers.some((marker) => content.includes(marker))) {
          archiveContainsPlaintextPii = true
        }
      }
    }
    await scanArchiveDir(artifactPath)

    const backupTimestamp = new Date()
    // Ensure post-backup erasure finishedAt timestamps are strictly > backupTimestamp
    await new Promise((resolve) => setTimeout(resolve, 25))

    // Step 2: Execute REAL post-backup Data Exit erasures on source_db and record external off-DB register
    const sourceHardDelete = await runDataExitErasureOperation(sourceOrm, fixturePlanSecret, {
      tenantId: seeded.tenantA.tenantId,
      organizationId: seeded.tenantA.orgId,
      actorUserId: seeded.tenantA.operatorUserId,
      mode: 'hard_delete',
      hardDeletePolicy: 'strict',
      subjects: [
        { kind: 'customers:person', id: seeded.tenantA.deleteSubject.personId },
        { kind: 'auth:user', id: seeded.tenantA.deleteSubject.userId },
        { kind: 'customer_accounts:user', id: seeded.tenantA.deleteSubject.portalUserId },
      ],
      verifiedIdentifiers: [{ kind: 'email', value: seeded.tenantA.deleteSubject.email }],
      reasonCode: 'dsr_art17_request',
      ticketRef: 'DSR-REPLAY-DEL',
    })
    const hardDeleteFinishedAt = new Date(backupTimestamp.getTime() + 1_000).toISOString()

    const sourceAnonymize = await runDataExitErasureOperation(sourceOrm, fixturePlanSecret, {
      tenantId: seeded.tenantA.tenantId,
      organizationId: seeded.tenantA.orgId,
      actorUserId: seeded.tenantA.operatorUserId,
      mode: 'anonymize',
      hardDeletePolicy: 'strict',
      subjects: [{ kind: 'customers:person', id: seeded.tenantA.anonymizeSubject.personId }],
      verifiedIdentifiers: [{ kind: 'email', value: seeded.tenantA.anonymizeSubject.email }],
      reasonCode: 'dsr_art17_request',
      ticketRef: 'DSR-REPLAY-ANON',
    })
    const anonymizeFinishedAt = new Date(backupTimestamp.getTime() + 2_000).toISOString()

    // Write encrypted external off-database erasure register (separate from backup archive)
    // Includes a pre-backup entry (finishedAt < backupTimestamp) to prove timestamp cutoff skips it.
    const preBackupEntryId = 'pre-backup-entry-skipped'
    const externalRegister: ExternalErasureReplayRegister = {
      schemaVersion: 1,
      entries: [
        {
          entryId: preBackupEntryId,
          finishedAt: new Date(backupTimestamp.getTime() - 60_000).toISOString(),
          tenantId: seeded.tenantA.tenantId,
          organizationId: seeded.tenantA.orgId,
          actorUserId: seeded.tenantA.operatorUserId,
          mode: 'hard_delete',
          hardDeletePolicy: 'strict',
          subjects: [{ kind: 'customers:person', id: seeded.tenantA.controlPerson.personId }],
          verifiedIdentifiers: [],
          sourceRunId: randomUUID(),
          sourceCertificateSha256: createHash('sha256').update('pre-backup-completed').digest('hex'),
          reasonCode: 'retention_review',
          ticketRef: 'DSR-PRE-BACKUP',
        },
        {
          entryId: 'post-backup-hard-delete',
          finishedAt: hardDeleteFinishedAt,
          tenantId: seeded.tenantA.tenantId,
          organizationId: seeded.tenantA.orgId,
          actorUserId: seeded.tenantA.operatorUserId,
          mode: 'hard_delete',
          hardDeletePolicy: 'strict',
          subjects: [
            { kind: 'customers:person', id: seeded.tenantA.deleteSubject.personId },
            { kind: 'auth:user', id: seeded.tenantA.deleteSubject.userId },
            { kind: 'customer_accounts:user', id: seeded.tenantA.deleteSubject.portalUserId },
          ],
          verifiedIdentifiers: [{ kind: 'email', value: seeded.tenantA.deleteSubject.email }],
          sourceRunId: sourceHardDelete.runId,
          sourceCertificateSha256: sourceHardDelete.certificateSha256,
          reasonCode: 'dsr_art17_request',
          ticketRef: 'DSR-REPLAY-DEL',
        },
        {
          entryId: 'post-backup-anonymize',
          finishedAt: anonymizeFinishedAt,
          tenantId: seeded.tenantA.tenantId,
          organizationId: seeded.tenantA.orgId,
          actorUserId: seeded.tenantA.operatorUserId,
          mode: 'anonymize',
          hardDeletePolicy: 'strict',
          subjects: [{ kind: 'customers:person', id: seeded.tenantA.anonymizeSubject.personId }],
          verifiedIdentifiers: [{ kind: 'email', value: seeded.tenantA.anonymizeSubject.email }],
          sourceRunId: sourceAnonymize.runId,
          sourceCertificateSha256: sourceAnonymize.certificateSha256,
          reasonCode: 'dsr_art17_request',
          ticketRef: 'DSR-REPLAY-ANON',
        },
      ],
    }
    await writeEncryptedReplayRegister(registerPath, externalRegister, [registerRecipient], {
      backupArchiveRoot: archiveDir,
    })

    // Step 3: Negative safety check — restoring onto source DB MUST be refused by real backup engine
    const sameDbPreflight = await execBackupCliIsolated(
      [
        'preflight',
        '--operation',
        'restore',
        '--target-service',
        'source',
        '--artifact',
        artifactPath,
        '--trusted-manifest-sha256',
        manifestSha256,
        '--identity-file',
        backupIdentityFile,
        '--workspace',
        workspaceDir,
        '--binaries-dir',
        binDir,
        '--progress',
        'none',
        '--json',
      ],
      backupEnv,
    )
    const sameDatabaseRefusalCode = String(
      (sameDbPreflight.json?.error as { code?: string } | undefined)?.code ?? '',
    )
    if (
      sameDbPreflight.code !== 3 ||
      !['BACKUP_TARGET_NOT_EMPTY', 'BACKUP_TARGET_IS_SOURCE'].includes(sameDatabaseRefusalCode)
    ) {
      throw new Error(
        `[backups-replay-fixture] Expected non-empty/source-collision refusal on source DB, got code=${sameDbPreflight.code} body=${sameDbPreflight.stdout}`,
      )
    }

    // Positive isolated restore preflight + restore into disposable empty restore_db
    const restorePreflight = await execBackupCliIsolated(
      [
        'preflight',
        '--operation',
        'restore',
        '--target-service',
        'restore',
        '--artifact',
        artifactPath,
        '--trusted-manifest-sha256',
        manifestSha256,
        '--identity-file',
        backupIdentityFile,
        '--workspace',
        workspaceDir,
        '--binaries-dir',
        binDir,
        '--progress',
        'none',
        '--json',
      ],
      backupEnv,
    )
    if (restorePreflight.code !== 0 || !restorePreflight.json) {
      throw new Error(
        `[backups-replay-fixture] Restore preflight failed (code=${restorePreflight.code}): stdout=${restorePreflight.stdout} stderr=${restorePreflight.stderr}`,
      )
    }
    const confirmationChallenge = String(restorePreflight.json.confirmationChallenge ?? '')
    if (!confirmationChallenge) {
      throw new Error('[backups-replay-fixture] Missing confirmationChallenge from restore preflight')
    }

    const restoreReportPath = join(workspaceDir, 'isolated-restore.report.json')
    const restoreRes = await execBackupCliIsolated(
      [
        'restore',
        '--target-service',
        'restore',
        '--artifact',
        artifactPath,
        '--trusted-manifest-sha256',
        manifestSha256,
        '--confirm-target',
        confirmationChallenge,
        '--identity-file',
        backupIdentityFile,
        '--workspace',
        workspaceDir,
        '--binaries-dir',
        binDir,
        '--report',
        restoreReportPath,
        '--progress',
        'none',
        '--json',
      ],
      backupEnv,
    )
    if (restoreRes.code !== 0 || !restoreRes.json) {
      throw new Error(
        `[backups-replay-fixture] Isolated restore failed (code=${restoreRes.code}): stdout=${restoreRes.stdout} stderr=${restoreRes.stderr}`,
      )
    }
    const restoreReport = JSON.parse(await readFile(restoreReportPath, 'utf8')) as {
      quarantined?: boolean
      promotionReady?: boolean
      status?: string
    }

    // Step 4: Connect to isolated restore_db and PROVE pre-erasure values were resurrected before replay
    const restoreUrl = `postgresql://${pgUser}:${pgPassword}@127.0.0.1:${hostPort}/${restoreDbName}`
    restoreClient = new Client({
      host: '127.0.0.1',
      port: hostPort,
      user: pgUser,
      password: pgPassword,
      database: restoreDbName,
      ssl: false,
    })
    await restoreClient.connect()

    const countRestoredContacts = async (client: Client) => (
      await client.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM customer_contact_points WHERE tenant_id = $1 AND organization_id = $2 AND entity_id IN ($3, $4)',
        [seeded.tenantA.tenantId, seeded.tenantA.orgId, seeded.tenantA.deleteSubject.personId, seeded.tenantA.anonymizeSubject.personId],
      )
    ).rows[0]?.count ?? -1
    const preReplayResurrection = {
      restoredContactPointCount: await countRestoredContacts(restoreClient),
      deletePersonPresent:
        (
          await restoreClient.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM customer_entities WHERE id = $1 AND primary_email = $2',
            [seeded.tenantA.deleteSubject.personId, seeded.tenantA.deleteSubject.email],
          )
        ).rows[0]?.count === 1,
      deleteUserPresent:
        (
          await restoreClient.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM users WHERE id = $1 AND email = $2',
            [seeded.tenantA.deleteSubject.userId, seeded.tenantA.deleteSubject.email],
          )
        ).rows[0]?.count === 1,
      deletePortalUserPresent:
        (
          await restoreClient.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM customer_users WHERE id = $1 AND email = $2',
            [seeded.tenantA.deleteSubject.portalUserId, seeded.tenantA.deleteSubject.email],
          )
        ).rows[0]?.count === 1,
      deleteConsentIpIntact:
        (
          await restoreClient.query<{ ip_address: string | null }>(
            'SELECT ip_address FROM user_consents WHERE id = $1',
            [seeded.tenantA.deleteSubject.consentId],
          )
        ).rows[0]?.ip_address === seeded.tenantA.deleteSubject.consentIp,
      deleteActionLogUnstripped:
        (
          await restoreClient.query<{ stripped_at: Date | null; snapshot_after: unknown }>(
            'SELECT stripped_at, snapshot_after FROM action_logs WHERE id = $1',
            [seeded.tenantA.deleteSubject.personActionLogId],
          )
        ).rows[0]?.stripped_at === null,
      deleteIndexPresent:
        (
          await restoreClient.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM entity_indexes WHERE entity_id = $1',
            [seeded.tenantA.deleteSubject.personId],
          )
        ).rows[0]?.count === 1,
      deleteCustomFieldsCount:
        (
          await restoreClient.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM custom_field_values WHERE record_id = $1',
            [seeded.tenantA.deleteSubject.personId],
          )
        ).rows[0]?.count ?? 0,
      priorSubjectExportActive:
        (
          await restoreClient.query<{ status: string }>(
            'SELECT status FROM data_exit_runs WHERE id = $1',
            [seeded.tenantA.deleteSubject.priorExportRunId],
          )
        ).rows[0]?.status === 'completed',
      anonymizePersonPreErasureIntact:
        (
          await restoreClient.query<{ display_name: string | null; anonymized_at: Date | null }>(
            'SELECT display_name, anonymized_at FROM customer_entities WHERE id = $1',
            [seeded.tenantA.anonymizeSubject.personId],
          )
        ).rows[0]?.anonymized_at === null,
      sourceErasureRunsAbsentFromRestore:
        (
          await restoreClient.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM data_exit_runs WHERE id IN ($1, $2)',
            [sourceHardDelete.runId, sourceAnonymize.runId],
          )
        ).rows[0]?.count === 0,
    }

    // Step 5: Decrypt off-DB replay register, filter finishedAt > backupTimestamp, and replay on restore_db BEFORE reopening
    restoreOrm = await MikroORM.init({
      clientUrl: restoreUrl,
      entities: REPLAY_FIXTURE_ENTITIES,
      metadataProvider: ReflectMetadataProvider,
    })

    // Also verify cross-tenant operator is denied on isolated restore DB (RBAC / tenant boundary enforced on replay)
    let unauthorizedOperatorDenied = false
    {
      const unauthorizedContainer = createReplayContainer(restoreOrm.em.fork())
      try {
        await authorizeCliOperator(unauthorizedContainer, {
          actorUserId: seeded.tenantB.operatorUserId,
          tenantId: seeded.tenantA.tenantId,
          organizationId: seeded.tenantA.orgId,
          requiredFeatures: requiredFeaturesForErasureMode('hard_delete', 'strict'),
        })
      } catch {
        unauthorizedOperatorDenied = true
      } finally {
        await unauthorizedContainer.dispose()
      }
    }

    const decryptedRegister = await readEncryptedReplayRegister(registerPath, [registerIdentity])
    const selectedEntries = selectReplayEntriesAfterBackup(decryptedRegister, backupTimestamp)
    const replayedByEntryId = new Map<string, ErasureExecutionEvidence>()
    for (const entry of selectedEntries) {
      const result = await runDataExitErasureOperation(restoreOrm, fixturePlanSecret, {
        tenantId: entry.tenantId,
        organizationId: entry.organizationId,
        actorUserId: entry.actorUserId,
        mode: entry.mode,
        hardDeletePolicy: entry.hardDeletePolicy,
        subjects: entry.subjects,
        verifiedIdentifiers: entry.verifiedIdentifiers,
        reasonCode: entry.reasonCode,
        ticketRef: entry.ticketRef,
      })
      replayedByEntryId.set(entry.entryId, result)
    }

    const replayedHardDelete = replayedByEntryId.get('post-backup-hard-delete')
    const replayedAnonymize = replayedByEntryId.get('post-backup-anonymize')
    if (!replayedHardDelete || !replayedAnonymize) {
      throw new Error(
        `[backups-replay-fixture] Expected both post-backup entries to replay; got ${JSON.stringify(selectedEntries.map((entry) => entry.entryId))}`,
      )
    }

    // Step 6: Verify ALL post-replay invariants on restore_db before reopening
    const erasedMarkers = [
      seeded.tenantA.deleteSubject.marker,
      seeded.tenantA.deleteSubject.email,
      seeded.tenantA.deleteSubject.addressMarker,
      seeded.tenantA.deleteSubject.customFieldMarker,
      seeded.tenantA.deleteSubject.softDeletedCustomFieldMarker,
      seeded.tenantA.deleteSubject.consentIp,
      seeded.tenantA.deleteSubject.consentSource,
      seeded.tenantA.anonymizeSubject.marker,
      seeded.tenantA.anonymizeSubject.email,
      seeded.tenantA.anonymizeSubject.addressMarker,
    ]
    const publicSchemaResidueHits = await scanPublicSchemaForMarkers(restoreClient, erasedMarkers)

    const deletePersonCount =
      (
        await restoreClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM customer_entities WHERE id = $1',
          [seeded.tenantA.deleteSubject.personId],
        )
      ).rows[0]?.count ?? -1
    const deleteUserCount =
      (
        await restoreClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM users WHERE id = $1',
          [seeded.tenantA.deleteSubject.userId],
        )
      ).rows[0]?.count ?? -1
    const deletePortalUserCount =
      (
        await restoreClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM customer_users WHERE id = $1',
          [seeded.tenantA.deleteSubject.portalUserId],
        )
      ).rows[0]?.count ?? -1
    const deleteCustomFieldsCount =
      (
        await restoreClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM custom_field_values WHERE record_id = $1',
          [seeded.tenantA.deleteSubject.personId],
        )
      ).rows[0]?.count ?? -1
    const deleteEntityIndexCount =
      (
        await restoreClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM entity_indexes WHERE entity_id = $1',
          [seeded.tenantA.deleteSubject.personId],
        )
      ).rows[0]?.count ?? -1

    const priorExportAfter = (
      await restoreClient.query<{ status: string; subject_request: { identifiers?: unknown[] } | null }>(
        'SELECT status, subject_request FROM data_exit_runs WHERE id = $1',
        [seeded.tenantA.deleteSubject.priorExportRunId],
      )
    ).rows[0]

    const delActionLogAfter = (
      await restoreClient.query<{
        stripped_at: Date | null
        snapshot_before: unknown
        snapshot_after: unknown
        command_payload: unknown
      }>(
        'SELECT stripped_at, snapshot_before, snapshot_after, command_payload FROM action_logs WHERE id = $1',
        [seeded.tenantA.deleteSubject.personActionLogId],
      )
    ).rows[0]
    const deleteActionLogStripped =
      Boolean(delActionLogAfter?.stripped_at) &&
      delActionLogAfter?.snapshot_before === null &&
      delActionLogAfter?.snapshot_after === null &&
      delActionLogAfter?.command_payload === null

    // Permissible Art. 7(1) consent retention evidence
    const delConsentAfter = (
      await restoreClient.query<{
        user_id: string
        consent_type: string
        is_granted: boolean
        granted_at: Date | null
        withdrawn_at: Date | null
        ip_address: string | null
        source: string | null
        integrity_hash: string | null
      }>(
        'SELECT user_id, consent_type, is_granted, granted_at, withdrawn_at, ip_address, source, integrity_hash FROM user_consents WHERE id = $1',
        [seeded.tenantA.deleteSubject.consentId],
      )
    ).rows[0]
    const expectedScrubbedHash = delConsentAfter
      ? computeConsentIntegrityHash({
          userId: delConsentAfter.user_id,
          consentType: delConsentAfter.consent_type,
          isGranted: delConsentAfter.is_granted,
          grantedAt: delConsentAfter.granted_at,
          withdrawnAt: delConsentAfter.withdrawn_at,
          ipAddress: null,
          source: null,
        })
      : ''

    // Subject 2 anonymization + shared deal + rebuilt index
    const anonPersonAfter = (
      await restoreClient.query<{
        display_name: string | null
        primary_email: string | null
        anonymized_at: Date | null
      }>(
        'SELECT display_name, primary_email, anonymized_at FROM customer_entities WHERE id = $1',
        [seeded.tenantA.anonymizeSubject.personId],
      )
    ).rows[0]
    const anonPersonAddressCount =
      (
        await restoreClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM customer_addresses WHERE entity_id = $1',
          [seeded.tenantA.anonymizeSubject.personId],
        )
      ).rows[0]?.count ?? -1
    const anonActionLogAfter = (
      await restoreClient.query<{ stripped_at: Date | null; snapshot_after: unknown }>(
        'SELECT stripped_at, snapshot_after FROM action_logs WHERE id = $1',
        [seeded.tenantA.anonymizeSubject.personActionLogId],
      )
    ).rows[0]
    const anonIndexAfter = (
      await restoreClient.query<{ doc: unknown }>(
        'SELECT doc FROM entity_indexes WHERE entity_id = $1',
        [seeded.tenantA.anonymizeSubject.personId],
      )
    ).rows[0]
    const sharedDealAfter = (
      await restoreClient.query<{ title: string }>(
        'SELECT title FROM customer_deals WHERE id = $1',
        [seeded.tenantA.anonymizeSubject.sharedDealId],
      )
    ).rows[0]

    // Tenant A & Tenant B independent controls survival
    const tenantAControlAfter = (
      await restoreClient.query<{ display_name: string; primary_email: string; anonymized_at: Date | null }>(
        'SELECT display_name, primary_email, anonymized_at FROM customer_entities WHERE id = $1',
        [seeded.tenantA.controlPerson.personId],
      )
    ).rows[0]
    const tenantAOperatorAfter = (
      await restoreClient.query<{ email: string; is_confirmed: boolean; deleted_at: Date | null; anonymized_at: Date | null }>(
        'SELECT email, is_confirmed, deleted_at, anonymized_at FROM users WHERE id = $1',
        [seeded.tenantA.operatorUserId],
      )
    ).rows[0]
    const tenantAConfigAfter = (
      await restoreClient.query<{ value_json: unknown }>(
        'SELECT value_json FROM module_configs WHERE id = $1',
        [seeded.tenantA.configId],
      )
    ).rows[0]

    const tenantBPersonAfter = (
      await restoreClient.query<{ display_name: string; primary_email: string; anonymized_at: Date | null }>(
        'SELECT display_name, primary_email, anonymized_at FROM customer_entities WHERE id = $1',
        [seeded.tenantB.controlPersonId],
      )
    ).rows[0]
    const tenantBConfigAfter = (
      await restoreClient.query<{ value_json: unknown }>(
        'SELECT value_json FROM module_configs WHERE id = $1',
        [seeded.tenantB.configId],
      )
    ).rows[0]
    const tenantBConsentAfter = (
      await restoreClient.query<{ ip_address: string | null }>(
        'SELECT ip_address FROM user_consents WHERE id = $1',
        [seeded.tenantB.consentId],
      )
    ).rows[0]
    const tenantBActionLogAfter = (
      await restoreClient.query<{ stripped_at: Date | null; snapshot_after: unknown }>(
        'SELECT stripped_at, snapshot_after FROM action_logs WHERE id = $1',
        [seeded.tenantB.actionLogId],
      )
    ).rows[0]
    const tenantBIndexAfter = (
      await restoreClient.query<{ doc: unknown }>(
        'SELECT doc FROM entity_indexes WHERE entity_id = $1',
        [seeded.tenantB.controlPersonId],
      )
    ).rows[0]

    // Idempotent re-replay preview check on already-deleted Subject 1 in restore_db
    const reReplayContainer = createReplayContainer(restoreOrm.em.fork())
    let idempotentReReplayRootTotal = -1
    try {
      const service = createDataExitSubjectErasureService({
        container: reReplayContainer,
        em: restoreOrm.em.fork(),
        enqueue: async () => undefined,
        secret: fixturePlanSecret,
      })
      const secondPreview = await service.previewErasure(
        {
          actorUserId: seeded.tenantA.operatorUserId,
          tenantId: seeded.tenantA.tenantId,
          organizationId: seeded.tenantA.orgId,
          via: 'cli',
        },
        {
          mode: 'hard_delete',
          hardDeletePolicy: 'strict',
          target: {
            subjects: [
              { kind: 'customers:person', id: seeded.tenantA.deleteSubject.personId },
              { kind: 'auth:user', id: seeded.tenantA.deleteSubject.userId },
              { kind: 'customer_accounts:user', id: seeded.tenantA.deleteSubject.portalUserId },
            ],
          },
        },
      )
      idempotentReReplayRootTotal = secondPreview.classes
        .filter((entry) => entry.erasePhase === 'root')
        .reduce((sum, entry) => sum + entry.deleted + entry.anonymized, 0)
    } finally {
      await reReplayContainer.dispose()
    }

    return {
      backup: {
        backupId,
        manifestSha256,
        encryption,
        archiveContainsPlaintextPii,
        backupTimestampIso: backupTimestamp.toISOString(),
        verifyExitCode: verifyRes.code,
        sourceDatabaseName: sourceDbName,
        restoreDatabaseName: restoreDbName,
        sourceDatabaseOid,
        restoreDatabaseOid,
        sameDatabaseRefusalCode,
        restoreQuarantined: restoreReport.quarantined === true,
        restorePromotionReady: restoreReport.promotionReady === false,
      },
      sourceErasures: {
        hardDelete: sourceHardDelete,
        anonymize: sourceAnonymize,
      },
      register: {
        totalEntries: decryptedRegister.entries.length,
        selectedPostBackupCount: selectedEntries.length,
        selectedEntryIds: selectedEntries.map((entry: ExternalErasureReplayEntry) => entry.entryId),
        skippedPreBackupEntryId: preBackupEntryId,
      },
      preReplayResurrection,
      replayedErasures: {
        hardDelete: replayedHardDelete,
        anonymize: replayedAnonymize,
      },
      postReplayVerification: {
        publicSchemaResidueHits,
        deletePersonCount,
        remainingContactPointCount: await countRestoredContacts(restoreClient),
        deleteUserCount,
        deletePortalUserCount,
        deleteCustomFieldsCount,
        deleteEntityIndexCount,
        priorSubjectExportStatus: priorExportAfter?.status ?? 'missing',
        priorSubjectExportIdentifierCount: priorExportAfter?.subject_request?.identifiers?.length ?? -1,
        deleteActionLogStripped,
        deleteConsentRetained:
          Boolean(delConsentAfter) &&
          delConsentAfter.consent_type === 'terms' &&
          delConsentAfter.is_granted === true,
        deleteConsentIpScrubbed: delConsentAfter?.ip_address === null,
        deleteConsentSourceScrubbed: delConsentAfter?.source === null,
        deleteConsentIntegrityValid:
          Boolean(delConsentAfter?.integrity_hash) && delConsentAfter.integrity_hash === expectedScrubbedHash,
        anonymizePersonAnonymized: Boolean(anonPersonAfter?.anonymized_at),
        anonymizePersonDisplayName: anonPersonAfter?.display_name ?? null,
        anonymizePersonPrimaryEmail: anonPersonAfter?.primary_email ?? null,
        anonymizePersonAddressCount: anonPersonAddressCount,
        anonymizeActionLogStripped:
          Boolean(anonActionLogAfter?.stripped_at) && anonActionLogAfter?.snapshot_after === null,
        anonymizeEntityIndexContainsPreErasureMarker: JSON.stringify(anonIndexAfter?.doc ?? null)
          .toLowerCase()
          .includes(seeded.tenantA.anonymizeSubject.marker.toLowerCase()),
        sharedDealPreserved: sharedDealAfter?.title === seeded.tenantA.anonymizeSubject.sharedDealTitle,
        tenantAControlPersonIntact:
          tenantAControlAfter?.display_name === `Control A ${seeded.tenantA.controlPerson.marker}` &&
          tenantAControlAfter?.primary_email === seeded.tenantA.controlPerson.email &&
          tenantAControlAfter?.anonymized_at === null,
        tenantAOperatorActive:
          tenantAOperatorAfter?.email === seeded.tenantA.operatorEmail &&
          tenantAOperatorAfter?.is_confirmed === true &&
          tenantAOperatorAfter?.deleted_at === null &&
          tenantAOperatorAfter?.anonymized_at === null,
        tenantAConfigIntact: isDeepStrictEqual(tenantAConfigAfter?.value_json, seeded.tenantA.configValue),
        tenantBPersonIntact:
          tenantBPersonAfter?.display_name === `Control B ${seeded.tenantB.controlMarker}` &&
          tenantBPersonAfter?.primary_email === seeded.tenantB.controlPersonEmail &&
          tenantBPersonAfter?.anonymized_at === null,
        tenantBConfigIntact: isDeepStrictEqual(tenantBConfigAfter?.value_json, seeded.tenantB.configValue),
        tenantBConsentIpIntact: tenantBConsentAfter?.ip_address === seeded.tenantB.consentIp,
        tenantBActionLogUnstripped:
          tenantBActionLogAfter?.stripped_at === null &&
          JSON.stringify(tenantBActionLogAfter?.snapshot_after ?? null).includes(seeded.tenantB.controlMarker),
        tenantBEntityIndexIntact: JSON.stringify(tenantBIndexAfter?.doc ?? null).includes(
          seeded.tenantB.controlMarker,
        ),
        idempotentReReplayRootTotal,
        unauthorizedOperatorDenied,
      },
    }
  } finally {
    await restoreOrm?.close(true).catch(() => undefined)
    await sourceOrm?.close(true).catch(() => undefined)
    await restoreClient?.end().catch(() => undefined)
    await adminClient?.end().catch(() => undefined)
    if (containerId) {
      await execFile(dockerBinary, ['stop', '--time', '3', containerId], { timeout: 15_000 }).catch(() => undefined)
    }
    if (previousModules) {
      registerModules(previousModules)
    } else {
      registerModules([])
    }
    if (previousEntityIds) {
      registerEntityIds(previousEntityIds)
    }
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(fixtureDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
