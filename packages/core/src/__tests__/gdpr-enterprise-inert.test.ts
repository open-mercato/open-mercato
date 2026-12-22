import fs from 'node:fs'
import path from 'node:path'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import {
  findApiRouteManifestMatch,
  findRouteManifestMatch,
  type ApiRouteManifestEntry,
  type BackendRouteManifestEntry,
  type HttpMethod,
  type Module,
} from '@open-mercato/shared/modules/registry'
import { getPrivacyDeclarations } from '@open-mercato/shared/modules/privacy'
import { privacy as authPrivacy } from '@open-mercato/core/modules/auth/privacy'
import { privacy as customersPrivacy } from '@open-mercato/core/modules/customers/privacy'
import { privacy as customerAccountsPrivacy } from '@open-mercato/core/modules/customer_accounts/privacy'
import { privacy as entitiesPrivacy } from '@open-mercato/core/modules/entities/privacy'
import { privacy as attachmentsPrivacy } from '@open-mercato/core/modules/attachments/privacy'
import { privacy as auditLogsPrivacy } from '@open-mercato/core/modules/audit_logs/privacy'
import { privacy as queryIndexPrivacy } from '@open-mercato/core/modules/query_index/privacy'
import { register as registerAuthDi } from '@open-mercato/core/modules/auth/di'
import { register as registerCustomersDi } from '@open-mercato/core/modules/customers/di'
import { register as registerCustomerAccountsDi } from '@open-mercato/core/modules/customer_accounts/di'
import { register as registerEntitiesDi } from '@open-mercato/core/modules/entities/di'
import { register as registerAttachmentsDi } from '@open-mercato/core/modules/attachments/di'
import { register as registerAuditLogsDi } from '@open-mercato/core/modules/audit_logs/di'
import { register as registerQueryIndexDi } from '@open-mercato/core/modules/query_index/di'
import { setup as authSetup } from '@open-mercato/core/modules/auth/setup'
import { setup as customersSetup } from '@open-mercato/core/modules/customers/setup'
import { setup as customerAccountsSetup } from '@open-mercato/core/modules/customer_accounts/setup'
import { setup as entitiesSetup } from '@open-mercato/core/modules/entities/setup'
import { setup as attachmentsSetup } from '@open-mercato/core/modules/attachments/setup'
import { setup as auditLogsSetup } from '@open-mercato/core/modules/audit_logs/setup'
import { setup as queryIndexSetup } from '@open-mercato/core/modules/query_index/setup'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages')

const ENTERPRISE_GDPR_DI_KEYS = [
  'dataExitSubjectService',
  'dataExitSubjectErasureDelegate',
  'dataExitPrivacyHandler',
  'privacyRequestService',
  'privacyRetentionService',
] as const

const DATA_EXIT_ERASURE_API_PROBES: ReadonlyArray<{ method: HttpMethod; path: string }> = [
  { method: 'POST', path: '/data_exit/subjects/resolve' },
  { method: 'POST', path: '/data_exit/subjects/erasure/preview' },
  { method: 'POST', path: '/data_exit/subjects/erasure' },
  { method: 'POST', path: '/data_exit/subjects/erasure/batch/preview' },
  { method: 'POST', path: '/data_exit/subjects/erasure/batch' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/approval-preview' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/approve' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/reject' },
  { method: 'POST', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/retry' },
  { method: 'GET', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111/certificate' },
  { method: 'GET', path: '/data_exit/runs' },
  { method: 'GET', path: '/data_exit/runs/11111111-1111-4111-8111-111111111111' },
]

const DATA_EXIT_AND_PRIVACY_UI_PROBES = [
  '/backend/config/data-exit',
  '/backend/config/data-exit/new',
  '/backend/config/data-exit/subject',
  '/backend/config/data-exit/11111111-1111-4111-8111-111111111111',
  '/backend/config/privacy/requests',
  '/backend/config/privacy/requests/11111111-1111-4111-8111-111111111111',
  '/backend/privacy',
] as const

const ENTERPRISE_GDPR_IMPORT_PATTERN =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]@open-mercato\/enterprise(?:\/modules\/(?:data_exit|privacy)(?:\/[^'"]*)?)?['"]/

const ENTERPRISE_GDPR_DI_RESOLVE_PATTERN =
  /(?:tryResolve|resolve)\s*\([^)]*['"](?:data_exit[^'"]*|dataExit[A-Za-z0-9_]*|privacyRequestService|privacyRetentionService)['"]/

const DATA_EXIT_QUEUE_PATTERN =
  /['"](?:data-exit-run|data-exit-dispatch-due|data-exit-expire)['"]/

const ENTERPRISE_GDPR_ACL_ID_PATTERN =
  /\bid\s*:\s*['"](?:data_exit\.|privacy\.|portal\.privacy_requests\.)/

function collectOssRuntimeSourceFiles(): string[] {
  const files: string[] = []
  const skipDirs = new Set([
    'node_modules',
    'dist',
    'generated',
    '__tests__',
    '__integration__',
    '__mocks__',
    'test-utils',
    'testing',
    'template',
    'agentic',
  ])

  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
        files.push(full)
      }
    }
  }

  for (const pkgEntry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!pkgEntry.isDirectory()) continue
    if (pkgEntry.name === 'enterprise' || pkgEntry.name.startsWith('enterprise-')) continue
    if (pkgEntry.name === 'create-app') continue
    walk(path.join(PACKAGES_DIR, pkgEntry.name, 'src'))
  }

  return files
}

describe('Enterprise GDPR subject-erasure workflow stays inert without Enterprise modules', () => {
  const previousModules = tryGetModules()

  afterEach(() => {
    if (previousModules) {
      registerModules(previousModules)
    }
  })

  describe('1. Static OSS package isolation from Enterprise GDPR callers', () => {
    const ossFiles = collectOssRuntimeSourceFiles()

    it('scans OSS workspace packages excluding packages/enterprise*', () => {
      expect(ossFiles.length).toBeGreaterThan(200)
    })

    it('no OSS package runtime source imports @open-mercato/enterprise or its GDPR modules', () => {
      const offenders = ossFiles
        .filter((file) => ENTERPRISE_GDPR_IMPORT_PATTERN.test(fs.readFileSync(file, 'utf8')))
        .map((file) => path.relative(REPO_ROOT, file))
      expect(offenders).toEqual([])
    })

    it('no OSS package runtime source resolves Enterprise Data Exit or Privacy DI services', () => {
      const offenders = ossFiles
        .filter((file) => ENTERPRISE_GDPR_DI_RESOLVE_PATTERN.test(fs.readFileSync(file, 'utf8')))
        .map((file) => path.relative(REPO_ROOT, file))
      expect(offenders).toEqual([])
    })

    it('no OSS package runtime source registers Data Exit worker queues or Enterprise GDPR ACL feature IDs', () => {
      const queueOffenders = ossFiles
        .filter((file) => DATA_EXIT_QUEUE_PATTERN.test(fs.readFileSync(file, 'utf8')))
        .map((file) => path.relative(REPO_ROOT, file))
      const aclOffenders = ossFiles
        .filter((file) => path.basename(file) === 'acl.ts' && ENTERPRISE_GDPR_ACL_ID_PATTERN.test(fs.readFileSync(file, 'utf8')))
        .map((file) => path.relative(REPO_ROOT, file))
      expect({ queueOffenders, aclOffenders }).toEqual({ queueOffenders: [], aclOffenders: [] })
    })
  })

  describe('2. Real OSS privacy.ts declarations and DI handlers boot inert without data_exit or privacy', () => {
    it('registers core privacy declarations without exposing data_exit or privacy modules, routes, workers, CLI, or ACLs', () => {
      const ossModules: Module[] = [
        { id: 'auth', privacy: authPrivacy, setup: authSetup },
        { id: 'customers', privacy: customersPrivacy, setup: customersSetup },
        { id: 'customer_accounts', privacy: customerAccountsPrivacy, setup: customerAccountsSetup },
        { id: 'entities', privacy: entitiesPrivacy, setup: entitiesSetup },
        { id: 'attachments', privacy: attachmentsPrivacy, setup: attachmentsSetup },
        { id: 'audit_logs', privacy: auditLogsPrivacy, setup: auditLogsSetup },
        { id: 'query_index', privacy: queryIndexPrivacy, setup: queryIndexSetup },
      ]

      registerModules(ossModules)

      const registered = tryGetModules() ?? []
      expect(registered.some((mod) => mod.id === 'data_exit')).toBe(false)
      expect(registered.some((mod) => mod.id === 'privacy')).toBe(false)
      expect(registered.flatMap((mod) => mod.workers ?? [])).toEqual([])
      expect(registered.flatMap((mod) => mod.cli ?? [])).toEqual([])

      const declarations = getPrivacyDeclarations(registered)
      const declaredClassIds = declarations.flatMap((entry) => entry.dataClasses.map((dc) => dc.id))
      expect(declaredClassIds).toEqual(expect.arrayContaining([
        'auth.users',
        'customers.people',
        'customer_accounts.users',
        'entities.custom_field_values',
        'entities.custom_entity_records',
        'attachments.files',
        'audit_logs.action_logs',
        'query_index.entity_indexes',
      ]))
      expect(declaredClassIds.some((id) => id.startsWith('data_exit.') || id.startsWith('privacy.'))).toBe(false)

      const allDefaultFeatures = registered.flatMap((mod) => [
        ...Object.values(mod.setup?.defaultRoleFeatures ?? {}).flat(),
        ...Object.values(mod.setup?.defaultCustomerRoleFeatures ?? {}).flat(),
      ])
      expect(
        allDefaultFeatures.filter((feature) => feature.startsWith('data_exit.') || feature.startsWith('privacy.') || feature === 'portal.privacy_requests.submit'),
      ).toEqual([])
    })

    it('registers core DI privacy handlers with zero DB writes and zero Enterprise GDPR DI keys', () => {
      const em = {
        find: jest.fn(),
        findOne: jest.fn(),
        count: jest.fn(),
        nativeDelete: jest.fn(),
        nativeUpdate: jest.fn(),
        flush: jest.fn(),
        transactional: jest.fn(),
        getConnection: jest.fn(),
        fork: jest.fn(),
      }
      em.fork.mockReturnValue(em)

      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({
        em: asValue(em),
        dataEngine: asValue({}),
        eventBus: asValue({ emit: jest.fn(), emitEvent: jest.fn() }),
        cache: asValue(null),
        rbacService: asValue({ userHasAllFeatures: jest.fn(async () => false) }),
        tenantEncryptionService: asValue({}),
      })

      registerAuthDi(container as unknown as AppContainer)
      registerCustomersDi(container as unknown as AppContainer)
      registerCustomerAccountsDi(container as unknown as AppContainer)
      registerEntitiesDi(container as unknown as AppContainer)
      registerAttachmentsDi(container as unknown as AppContainer)
      registerAuditLogsDi(container as unknown as AppContainer)
      registerQueryIndexDi(container as unknown as AppContainer)

      for (const ossHandlerKey of [
        'authPrivacyHandler',
        'customersPrivacyHandler',
        'customerAccountsPrivacyHandler',
        'entitiesPrivacyHandler',
        'entitiesCustomRecordsPrivacyHandler',
        'attachmentsPrivacyHandler',
        'auditLogsPrivacyHandler',
        'queryIndexPrivacyHandler',
      ]) {
        expect(container.hasRegistration(ossHandlerKey)).toBe(true)
      }

      for (const enterpriseKey of ENTERPRISE_GDPR_DI_KEYS) {
        expect(container.hasRegistration(enterpriseKey)).toBe(false)
        expect(container.resolve(enterpriseKey, { allowUnregistered: true })).toBeUndefined()
      }

      // Bootstrapping OSS privacy declarations and DI handlers must not execute any database queries.
      expect(em.find).not.toHaveBeenCalled()
      expect(em.findOne).not.toHaveBeenCalled()
      expect(em.count).not.toHaveBeenCalled()
      expect(em.nativeDelete).not.toHaveBeenCalled()
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.transactional).not.toHaveBeenCalled()
      expect(em.getConnection).not.toHaveBeenCalled()
    })
  })

  describe('3. Public OSS route manifests leave Data Exit erasure APIs and UI routes unmatched', () => {
    const ossApiRoutes: ApiRouteManifestEntry[] = [
      {
        moduleId: 'auth',
        kind: 'route-file',
        path: '/auth/users',
        methods: ['GET', 'POST'],
        load: async () => ({}),
      },
      {
        moduleId: 'customers',
        kind: 'route-file',
        path: '/customers/people',
        methods: ['GET', 'POST'],
        load: async () => ({}),
      },
    ]

    const ossBackendRoutes: BackendRouteManifestEntry[] = [
      {
        moduleId: 'auth',
        pattern: '/backend/users',
        requireAuth: true,
        load: async () => ({ default: () => null }),
      },
      {
        moduleId: 'customers',
        pattern: '/backend/customers/people',
        requireAuth: true,
        load: async () => ({ default: () => null }),
      },
    ]

    it('matches public OSS API routes while rejecting every Data Exit erasure route as unmatched', () => {
      expect(findApiRouteManifestMatch(ossApiRoutes, 'GET', '/auth/users')?.route.moduleId).toBe('auth')
      expect(findApiRouteManifestMatch(ossApiRoutes, 'GET', '/customers/people')?.route.moduleId).toBe('customers')

      for (const probe of DATA_EXIT_ERASURE_API_PROBES) {
        expect(findApiRouteManifestMatch(ossApiRoutes, probe.method, probe.path)).toBeUndefined()
      }
    })

    it('matches public OSS backend pages while rejecting every Data Exit and Enterprise Privacy UI route', () => {
      expect(findRouteManifestMatch(ossBackendRoutes, '/backend/users')?.route.moduleId).toBe('auth')
      expect(findRouteManifestMatch(ossBackendRoutes, '/backend/customers/people')?.route.moduleId).toBe('customers')

      for (const pathname of DATA_EXIT_AND_PRIVACY_UI_PROBES) {
        expect(findRouteManifestMatch(ossBackendRoutes, pathname)).toBeUndefined()
      }
    })
  })
})
