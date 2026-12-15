/** @jest-environment node */
import {
  DATA_EXPORT_ACTION_LABEL_FALLBACK,
  DATA_EXPORT_COMMAND_ID,
  hasCrudExportFilters,
  logDataExport,
} from '@open-mercato/shared/lib/crud/export-audit'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { isReadReplicaEligible, registerReadReplicaRouter, withReadReplica } from '@open-mercato/shared/lib/db/read-routing'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const API_KEY_ID = '44444444-4444-4444-8444-444444444444'

function makeTelemetryRuntime(reportError: jest.Mock): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    reportError,
    shutdown: async () => {},
  }
}

describe('export-audit', () => {
  afterEach(() => {
    resetTelemetryRuntime()
    registerReadReplicaRouter(undefined)
    jest.restoreAllMocks()
  })

  describe('logDataExport', () => {
    it('writes one value-free data.export entry with actor, effective scope, and metadata', async () => {
      const log = jest.fn(async () => ({ id: 'log-1' }))
      const container = {
        hasRegistration: jest.fn((name: string) => name === 'actionLogService'),
        resolve: jest.fn((name: string) => (name === 'actionLogService' ? { log } : undefined)),
      }

      const recorded = await logDataExport({
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        resourceKind: 'customers:customer_entity',
        format: 'CSV',
        scope: 'full',
        rowCount: 14,
        filtered: false,
      })

      expect(recorded).toBe(true)
      expect(container.hasRegistration).toHaveBeenCalledWith('actionLogService')
      expect(log).toHaveBeenCalledTimes(1)
      const entry = log.mock.calls[0][0]
      expect(entry).toEqual({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        actorUserId: USER_ID,
        commandId: DATA_EXPORT_COMMAND_ID,
        actionLabel: DATA_EXPORT_ACTION_LABEL_FALLBACK,
        resourceKind: 'customers:customer_entity',
        context: {
          format: 'csv',
          scope: 'full',
          rowCount: 14,
          filtered: false,
        },
      })
      expect(Object.keys(entry.context).sort()).toEqual(['filtered', 'format', 'rowCount', 'scope'])
      expect(entry).not.toHaveProperty('resourceId')
      expect(entry).not.toHaveProperty('snapshotBefore')
      expect(entry).not.toHaveProperty('snapshotAfter')
      expect(entry).not.toHaveProperty('commandPayload')
      expect(entry).not.toHaveProperty('changes')
    })

    it('preserves explicit null organizationId scope and canonical API key actor subject', async () => {
      const log = jest.fn(async () => ({ id: 'log-2' }))
      const container = {
        hasRegistration: (name: string) => name === 'actionLogService',
        resolve: (name: string) => (name === 'actionLogService' ? { log } : undefined),
      }

      const recorded = await logDataExport({
        container,
        auth: {
          sub: `api_key:${API_KEY_ID}`,
          isApiKey: true,
          keyId: API_KEY_ID,
          tenantId: TENANT_ID,
          orgId: ORG_ID,
        },
        tenantId: TENANT_ID,
        organizationId: null,
        resourceKind: 'audit_logs:action_log',
        format: 'csv',
        scope: 'full',
        rowCount: 3,
        filtered: true,
      })

      expect(recorded).toBe(true)
      expect(log).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: null,
        actorUserId: `api_key:${API_KEY_ID}`,
        resourceKind: 'audit_logs:action_log',
        context: { format: 'csv', scope: 'full', rowCount: 3, filtered: true },
      }))
    })

    it('skips silently without error or reportError when actionLogService is not registered', async () => {
      const reportError = jest.fn()
      registerTelemetryRuntime(makeTelemetryRuntime(reportError))
      const resolve = jest.fn()
      const container = {
        hasRegistration: jest.fn(() => false),
        resolve,
      }

      const recorded = await logDataExport({
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        resourceKind: 'customers:customer_entity',
        format: 'csv',
        scope: 'page',
        rowCount: 5,
        filtered: false,
      })

      expect(recorded).toBe(false)
      expect(container.hasRegistration).toHaveBeenCalledWith('actionLogService')
      expect(resolve).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalled()
    })

    it('reports failures through reportError and resolves false without throwing', async () => {
      const reportError = jest.fn()
      registerTelemetryRuntime(makeTelemetryRuntime(reportError))
      const failure = new Error('action_logs insert failed')
      const container = {
        hasRegistration: () => true,
        resolve: () => ({ log: jest.fn(async () => { throw failure }) }),
      }

      const recorded = await logDataExport({
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        resourceKind: 'customers:customer_entity',
        format: 'csv',
        scope: 'full',
        rowCount: 2,
        filtered: false,
      })

      expect(recorded).toBe(false)
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(failure, {
        module: 'shared',
        code: 'shared.data_export_audit_log_failed',
        attributes: {
          resourceKind: 'customers:customer_entity',
          format: 'csv',
          scope: 'full',
        },
      })
    })

    it('forces primary DB routing when called inside a read-replica scope', async () => {
      registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
      let replicaEligibleDuringLog: boolean | null = null
      const log = jest.fn(async () => {
        replicaEligibleDuringLog = isReadReplicaEligible()
      })
      const container = {
        hasRegistration: () => true,
        resolve: () => ({ log }),
      }

      await withReadReplica(async () => {
        expect(isReadReplicaEligible()).toBe(true)
        await logDataExport({
          container,
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
          resourceKind: 'customers:customer_entity',
          format: 'csv',
          scope: 'full',
          rowCount: 1,
          filtered: false,
        })
      }, { source: 'api', module: 'customers' })

      expect(log).toHaveBeenCalledTimes(1)
      expect(replicaEligibleDuringLog).toBe(false)
    })
  })

  describe('hasCrudExportFilters', () => {
    it('returns false when only pagination, sorting, locale, and export controls are present', () => {
      expect(hasCrudExportFilters({
        rawQueryParams: {
          page: '1',
          pageSize: '50',
          sortField: 'createdAt',
          sortDir: 'desc',
          format: 'csv',
          exportScope: 'page',
          locale: 'en',
        },
        exportFullRequested: false,
      })).toBe(false)
    })

    it('returns false for empty filter strings', () => {
      expect(hasCrudExportFilters({
        rawQueryParams: { format: 'csv', search: '   ', status: '' },
        exportFullRequested: false,
      })).toBe(false)
    })

    it('returns true when a page export carries search, advanced filter, custom field, or ids', () => {
      expect(hasCrudExportFilters({
        rawQueryParams: { format: 'csv', search: 'alice@example.com' },
        exportFullRequested: false,
      })).toBe(true)

      expect(hasCrudExportFilters({
        rawQueryParams: { format: 'json', 'filter[status][eq]': 'active' },
        exportFullRequested: false,
      })).toBe(true)

      expect(hasCrudExportFilters({
        rawQueryParams: { format: 'csv' },
        exportFullRequested: false,
        idsParamProvided: true,
      })).toBe(true)
    })

    it('returns false for full exports unless an interceptor rewrote the query with filters', () => {
      expect(hasCrudExportFilters({
        rawQueryParams: { format: 'csv', exportScope: 'full', search: 'ignored-by-full-export' },
        exportFullRequested: true,
        interceptorRewroteQuery: false,
      })).toBe(false)

      expect(hasCrudExportFilters({
        rawQueryParams: { format: 'csv', exportScope: 'full' },
        exportFullRequested: true,
        interceptorRewroteQuery: true,
        interceptorQuery: { status: 'scoped' },
      })).toBe(true)
    })
  })
})
