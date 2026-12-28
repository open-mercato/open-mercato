import { Readable } from 'node:stream'
import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { AgentRunArtifact } from '../../data/entities'
import {
  AGENT_ARTIFACT_FILE_NAMESPACE,
  getArtifactBytes,
  type MinimalContainer,
} from './artifactFileStore'
import {
  AGENT_TRACE_ARTIFACT_NAMESPACE,
  AGENT_TRACE_CONTENT_NAMESPACE,
} from '../trace/artifactStore'

const logger = createLogger('agent_orchestrator').child({ component: 'artifact-data-exit' })

export const AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY = 'agentArtifactDataExitService' as const

const DATA_EXIT_PAGE_SIZE = 500
const DATA_EXIT_PARTITION_CODE = 'data_exit'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/
const ORG_SEGMENT_PREFIX = 'org_'
const TENANT_SEGMENT_PREFIX = 'tenant_'
const SHARED_ORG_SEGMENT = 'org_shared'
const SHARED_TENANT_SEGMENT = 'tenant_shared'
const EXCLUDED_STORAGE_NAMESPACES = new Set<string>([
  DATA_EXIT_PARTITION_CODE,
  AGENT_TRACE_ARTIFACT_NAMESPACE,
  AGENT_TRACE_CONTENT_NAMESPACE,
])

type StorageProxyLike = {
  _resolveService(scope: { tenantId: string; organizationId: string }): Promise<unknown>
}

export type AgentArtifactDataExitObjectRef = {
  id: string
  path: string
  contentType: string | null
  sizeBytes: number
}

export type AgentArtifactDataExitStream = {
  id: string
  fileName: string
  mimeType: string
  fileSize: number
  stream: Readable
}

export interface AgentArtifactDataExitService {
  enumerateForDataExit(
    scope: DataExitScope,
    options?: { signal?: AbortSignal },
  ): Promise<AgentArtifactDataExitObjectRef[]>
  openArtifactStream(
    scope: DataExitScope,
    artifactId: string,
  ): Promise<AgentArtifactDataExitStream>
}

function normalizeNonEmptyId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function createAbortError(): Error {
  const error = new Error('[internal] agent_orchestrator_data_exit_aborted')
  error.name = 'AbortError'
  return error
}

export function isValidAgentArtifactStorageKey(
  storageKey: unknown,
  tenantId: string,
  organizationId: string,
): storageKey is string {
  if (typeof storageKey !== 'string' || storageKey.length === 0) return false
  if (CONTROL_CHARS_RE.test(storageKey)) return false
  if (storageKey.startsWith('/') || storageKey.endsWith('/') || storageKey.includes('\\')) return false
  if (WINDOWS_DRIVE_RE.test(storageKey) || storageKey.includes('://')) return false

  const normalizedTenantId = normalizeNonEmptyId(tenantId)
  const normalizedOrgId = normalizeNonEmptyId(organizationId)
  if (!normalizedTenantId || !normalizedOrgId) return false

  const segments = storageKey.split('/')
  if (segments.length < 4) return false
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return false

  const expectedOrgSegment = `${ORG_SEGMENT_PREFIX}${normalizedOrgId}`.toLowerCase()
  const expectedTenantSegment = `${TENANT_SEGMENT_PREFIX}${normalizedTenantId}`.toLowerCase()
  if (expectedOrgSegment === SHARED_ORG_SEGMENT || expectedTenantSegment === SHARED_TENANT_SEGMENT) {
    return false
  }

  // Reject excluded namespaces (`data_exit`, `agent-trace-artifacts`, `agent-trace-content`),
  // shared segments (`org_shared`/`tenant_shared`), and any org_/tenant_ segment outside scope.
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    if (EXCLUDED_STORAGE_NAMESPACES.has(lower)) return false
    if (lower === SHARED_ORG_SEGMENT || lower === SHARED_TENANT_SEGMENT) return false
    if (lower.startsWith(ORG_SEGMENT_PREFIX) && lower !== expectedOrgSegment) return false
    if (lower.startsWith(TENANT_SEGMENT_PREFIX) && lower !== expectedTenantSegment) return false
  }

  // Must carry `<namespace>/org_<orgId>/tenant_<tenantId>/<fileName>` (optionally prefixed by safe pathPrefix segments).
  const namespaceIndex = segments.indexOf(AGENT_ARTIFACT_FILE_NAMESPACE)
  if (namespaceIndex < 0) return false
  if (segments.length !== namespaceIndex + 4) return false
  const orgSegment = segments[namespaceIndex + 1]?.toLowerCase()
  const tenantSegment = segments[namespaceIndex + 2]?.toLowerCase()
  const fileSegment = segments[namespaceIndex + 3]
  if (orgSegment !== expectedOrgSegment || tenantSegment !== expectedTenantSegment || !fileSegment) {
    return false
  }
  return true
}

function normalizeDataExitScope(scope: DataExitScope): { tenantId: string; organizationId: string | null } {
  const tenantId = normalizeNonEmptyId(scope?.tenantId)
  if (!tenantId) {
    throw new Error('[internal] agent_orchestrator_data_exit_scope_invalid')
  }
  if (scope.organizationId !== null && scope.organizationId !== undefined) {
    const normalizedOrg = normalizeNonEmptyId(scope.organizationId)
    if (!normalizedOrg) {
      throw new Error('[internal] agent_orchestrator_data_exit_scope_invalid')
    }
    return { tenantId, organizationId: normalizedOrg }
  }
  return { tenantId, organizationId: null }
}

function resolveOptional<T>(container: MinimalContainer, name: string): T | undefined {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration(name)) {
    return undefined
  }
  return tryResolve<T>(container, name)
}

async function verifyArtifactStorageScope(
  container: MinimalContainer,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const proxy = resolveOptional<StorageProxyLike>(container, 'storageService')
  if (!proxy || typeof proxy._resolveService !== 'function') {
    throw new Error('[internal] agent_artifact_storage_unavailable')
  }
  try {
    await proxy._resolveService(scope)
  } catch (error) {
    logger.warn('Agent artifact storage unavailable during GDPR return enumeration', {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.data_exit_storage_unavailable',
      attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId },
    })
    throw new Error('[internal] agent_artifact_storage_unavailable')
  }
}

export function createAgentArtifactDataExitService(container: MinimalContainer): AgentArtifactDataExitService {
  const resolveEm = (): EntityManager => {
    const em = resolveOptional<EntityManager>(container, 'em')
    if (!em) {
      throw new Error('[internal] agent_orchestrator_data_exit_service_unavailable')
    }
    return em
  }

  return {
    async enumerateForDataExit(
      scope: DataExitScope,
      options: { signal?: AbortSignal } = {},
    ): Promise<AgentArtifactDataExitObjectRef[]> {
      const { tenantId, organizationId } = normalizeDataExitScope(scope)
      const em = resolveEm()
      const decryptScope = { tenantId, organizationId: organizationId ?? undefined }
      const verifiedOrgScopes = new Set<string>()
      const byId = new Map<string, AgentArtifactDataExitObjectRef>()
      let lastId: string | null = null

      while (true) {
        if (options.signal?.aborted) {
          throw createAbortError()
        }
        const where: FilterQuery<AgentRunArtifact> = {
          tenantId,
          deletedAt: null,
          ...(organizationId ? { organizationId } : {}),
          ...(lastId ? { id: { $gt: lastId } } : {}),
        }
        const rows: AgentRunArtifact[] = await findWithDecryption(
          em,
          AgentRunArtifact,
          where,
          {
            fields: ['id', 'tenantId', 'organizationId', 'mimeType', 'fileSize', 'storageKey', 'deletedAt'],
            orderBy: { id: 'asc' },
            limit: DATA_EXIT_PAGE_SIZE,
          },
          decryptScope,
        )
        if (rows.length === 0) break

        for (const row of rows) {
          if (options.signal?.aborted) {
            throw createAbortError()
          }
          if (row.deletedAt != null) continue
          const rowTenantId = normalizeNonEmptyId(row.tenantId)
          const rowOrgId = normalizeNonEmptyId(row.organizationId)
          // Enforce strict per-row tenant and organization scope checks.
          if (rowTenantId !== tenantId || !rowOrgId) continue
          if (organizationId !== null && rowOrgId !== organizationId) continue

          if (
            typeof row.id !== 'string'
            || !UUID_RE.test(row.id)
            || !isValidAgentArtifactStorageKey(row.storageKey, rowTenantId, rowOrgId)
          ) {
            throw new Error('[internal] agent_artifact_storage_boundary_violation')
          }

          if (!verifiedOrgScopes.has(rowOrgId)) {
            await verifyArtifactStorageScope(container, { tenantId: rowTenantId, organizationId: rowOrgId })
            verifiedOrgScopes.add(rowOrgId)
          }

          const numericSize = Number(row.fileSize ?? 0)
          byId.set(row.id, {
            id: row.id,
            // Logical scoped path only; never expose raw S3 storageKey, prefix, or credentials.
            path: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${rowOrgId}/tenant_${rowTenantId}/${row.id}`,
            contentType: typeof row.mimeType === 'string' && row.mimeType.trim().length > 0 ? row.mimeType : null,
            sizeBytes: Number.isFinite(numericSize) && numericSize > 0 ? numericSize : 0,
          })
        }

        const nextLastId = rows[rows.length - 1]?.id ?? null
        if (rows.length < DATA_EXIT_PAGE_SIZE || !nextLastId || nextLastId === lastId) break
        lastId = nextLastId
      }

      return Array.from(byId.values()).sort((left, right) => left.id.localeCompare(right.id))
    },

    async openArtifactStream(
      scope: DataExitScope,
      artifactId: string,
    ): Promise<AgentArtifactDataExitStream> {
      const { tenantId, organizationId } = normalizeDataExitScope(scope)
      if (typeof artifactId !== 'string' || !UUID_RE.test(artifactId)) {
        throw new Error('[internal] agent_artifact_not_found')
      }
      const em = resolveEm()
      const row = await findOneWithDecryption(
        em,
        AgentRunArtifact,
        {
          id: artifactId,
          tenantId,
          deletedAt: null,
          ...(organizationId ? { organizationId } : {}),
        },
        undefined,
        { tenantId, organizationId: organizationId ?? undefined },
      )
      if (!row || row.deletedAt != null) {
        throw new Error('[internal] agent_artifact_not_found')
      }
      const rowTenantId = normalizeNonEmptyId(row.tenantId)
      const rowOrgId = normalizeNonEmptyId(row.organizationId)
      if (rowTenantId !== tenantId || !rowOrgId || (organizationId !== null && rowOrgId !== organizationId)) {
        throw new Error('[internal] agent_artifact_not_found')
      }
      if (!isValidAgentArtifactStorageKey(row.storageKey, rowTenantId, rowOrgId)) {
        throw new Error('[internal] agent_artifact_storage_boundary_violation')
      }

      const artifactScope = { tenantId: rowTenantId, organizationId: rowOrgId }
      await verifyArtifactStorageScope(container, artifactScope)
      const bytes = await getArtifactBytes(container, artifactScope, row.storageKey)
      if (!bytes) {
        throw new Error('[internal] agent_artifact_unreadable')
      }

      return {
        id: row.id,
        fileName: row.fileName,
        mimeType: row.mimeType,
        fileSize: bytes.length,
        stream: Readable.from([bytes]),
      }
    },
  }
}
