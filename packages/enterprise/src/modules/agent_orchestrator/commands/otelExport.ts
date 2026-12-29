import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { otelExportSettingsSchema, type OtelExportSettings } from '../data/validators'
import { loadInvokerAcl } from '../lib/access/agentInvokeAccess'
import { invokerFromAuth } from '../lib/access/invokeDenial'
import { hasTenantWideFeatures } from '../lib/access/tenantWideAuthority'
import {
  attachTenantConfigBeforeSnapshot,
  readTenantConfigBeforeSnapshot,
  readTenantConfigRow,
  undoTenantConfigAtomically,
  writeTenantConfigAtomically,
} from '../lib/settings/tenantConfigStore'
import {
  OTEL_EXPORT_CONFIG_MODULE,
  OTEL_EXPORT_CONFIG_NAME,
  resolveOtelExportDeployment,
} from '../lib/trace/otel/exportSettings'

export const UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID = 'agent_orchestrator.otelExportSettings.update'
export const OTEL_EXPORT_SETTINGS_RESOURCE_KIND = 'agent_orchestrator.otel_export_settings'
export const OTEL_EXPORT_WRITE_FEATURES = ['agent_orchestrator.agents.manage'] as const
export const OTEL_EXPORT_CONTENT_WRITE_FEATURES = [
  'agent_orchestrator.agents.manage',
  'agent_orchestrator.trace.view_content',
] as const

export const OTEL_EXPORT_CONTENT_ERRORS = {
  notAllowed: 'content_export_not_allowed',
} as const

export type OtelExportContentError = (typeof OTEL_EXPORT_CONTENT_ERRORS)[keyof typeof OTEL_EXPORT_CONTENT_ERRORS]

export const OTEL_EXPORT_DESTINATION_SETTING_ERRORS = {
  tenantEndpointsNotAllowed: 'tenant_endpoints_not_allowed',
} as const

export type OtelExportDestinationSettingError =
  (typeof OTEL_EXPORT_DESTINATION_SETTING_ERRORS)[keyof typeof OTEL_EXPORT_DESTINATION_SETTING_ERRORS]

const updateOtelExportSettingsSchema = z.object({
  tenantId: z.string().uuid(),
  settings: otelExportSettingsSchema,
})

export type UpdateOtelExportSettingsCommandInput = z.input<typeof updateOtelExportSettingsSchema>

export type UpdateOtelExportSettingsCommandResult = {
  settings: OtelExportSettings
  source: 'tenant'
  updatedAt: string | null
}

type OtelExportSettingsUndoPayload = {
  tenantId: string
  before: unknown
  after: OtelExportSettings | null
  afterUpdatedAt?: string | null
}

/**
 * Why the requested content mode cannot be saved, or `null` when it can.
 * `full` is refused only while the deployment denies content export
 * (`OM_AGENT_OTEL_EXPORT_CONTENT` is not `allow`). The caller must also hold
 * `OTEL_EXPORT_CONTENT_WRITE_FEATURES`.
 */
export function resolveOtelExportContentError(
  settings: Pick<OtelExportSettings, 'content'>,
  deployment: { contentAllowed: boolean },
): OtelExportContentError | null {
  if (settings.content !== 'full') return null
  return deployment.contentAllowed ? null : OTEL_EXPORT_CONTENT_ERRORS.notAllowed
}

/**
 * Why the requested destination cannot be saved, or `null` when it can:
 * `integration` is refused while the deployment denies tenant endpoints
 * (`OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS` is not `allow`).
 */
export function resolveOtelExportDestinationSettingError(
  settings: Pick<OtelExportSettings, 'destination'>,
  deployment: { tenantEndpointsAllowed: boolean },
): OtelExportDestinationSettingError | null {
  if (settings.destination !== 'integration') return null
  return deployment.tenantEndpointsAllowed ? null : OTEL_EXPORT_DESTINATION_SETTING_ERRORS.tenantEndpointsNotAllowed
}

function readStoredSettings(value: unknown): OtelExportSettings | null {
  const parsed = otelExportSettingsSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function requestsContentExport(value: unknown): boolean {
  const parsed = otelExportSettingsSchema.safeParse(value)
  return parsed.success && parsed.data.content === 'full'
}

/**
 * The settings apply to every organization of the tenant (an endpoint set here
 * receives every organization's traces), so a write needs the features in every
 * organization of the tenant, not only in the selected one. Fails closed.
 */
export async function hasOtelExportTenantWideFeatures(
  container: AwilixContainer,
  auth: CommandRuntimeContext['auth'],
  tenantId: string | null,
  features: readonly string[],
): Promise<boolean> {
  return hasTenantWideFeatures(container, auth, tenantId, features)
}

async function assertTenantWideFeatures(
  ctx: CommandRuntimeContext,
  tenantId: string,
  features: readonly string[],
): Promise<void> {
  if (!(await hasOtelExportTenantWideFeatures(ctx.container, ctx.auth, tenantId, features))) {
    throw new CrudHttpError(403, { error: '[internal] otel export settings need tenant-wide write features' })
  }
}

/**
 * Whether the actor holds every listed feature in the given organization scope.
 * Used by the test-span route, which only touches the caller organization's
 * destination and export ledger. Fails closed on any ACL failure.
 */
export async function hasOtelExportFeatures(
  container: AwilixContainer,
  auth: CommandRuntimeContext['auth'],
  scope: { tenantId: string | null; organizationId: string | null },
  features: readonly string[],
): Promise<boolean> {
  if (!auth) return false
  try {
    const acl = await loadInvokerAcl(container, invokerFromAuth(auth), scope)
    return authorizeFeatures(features, {
      grantedFeatures: acl.features,
      unrestricted: acl.isSuperAdmin,
    })
  } catch {
    return false
  }
}

function assertTenantMatchesActor(ctx: CommandRuntimeContext, tenantId: string): void {
  const actorTenantId = ctx.auth?.tenantId ?? null
  if (actorTenantId !== null && actorTenantId !== tenantId) {
    throw new CrudHttpError(403, { error: '[internal] otel export settings belong to another tenant' })
  }
}

/**
 * Saves the tenant's OTel export settings. Undoable: the log carries the
 * tenant row's previous value, so opting in to export is audited and
 * reversible; undoing the first save clears the row back to the disabled
 * default.
 */
export const updateOtelExportSettingsCommand: CommandHandler<
  UpdateOtelExportSettingsCommandInput,
  UpdateOtelExportSettingsCommandResult
> = {
  id: UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.manage'],
    tenantWide: true,
    canReplay: async ({ operation, ctx, logEntry }) => {
      const payload = extractUndoPayload<OtelExportSettingsUndoPayload>(logEntry)
      const tenantId = payload?.tenantId ?? logEntry.tenantId ?? null
      if (!tenantId) return false
      const actorTenantId = ctx.auth?.tenantId ?? null
      if (actorTenantId !== null && actorTenantId !== tenantId) return false
      const hasWriteAccess = await hasOtelExportTenantWideFeatures(
        ctx.container,
        ctx.auth,
        tenantId,
        OTEL_EXPORT_WRITE_FEATURES,
      )
      if (!hasWriteAccess) return false
      const targetState = operation === 'undo'
        ? (payload?.before ?? logEntry.snapshotBefore ?? null)
        : (payload?.after ?? logEntry.snapshotAfter ?? null)
      if (requestsContentExport(targetState)) {
        const hasContentAccess = await hasOtelExportTenantWideFeatures(
          ctx.container,
          ctx.auth,
          tenantId,
          OTEL_EXPORT_CONTENT_WRITE_FEATURES,
        )
        if (!hasContentAccess) return false
        if (operation === 'redo') {
          const parsed = readStoredSettings(targetState)
          if (parsed && resolveOtelExportContentError(parsed, resolveOtelExportDeployment())) {
            return false
          }
        }
      }
      const parsedTarget = readStoredSettings(targetState)
      if (parsedTarget && resolveOtelExportDestinationSettingError(parsedTarget, resolveOtelExportDeployment())) {
        return false
      }
      return true
    },
  },
  async prepare(rawInput, ctx) {
    const input = updateOtelExportSettingsSchema.parse(rawInput)
    const record = await readTenantConfigRow(ctx.container, {
      moduleId: OTEL_EXPORT_CONFIG_MODULE,
      name: OTEL_EXPORT_CONFIG_NAME,
      tenantId: input.tenantId,
    })
    return { before: record?.value ?? null }
  },
  async execute(rawInput, ctx) {
    const input = updateOtelExportSettingsSchema.parse(rawInput)
    assertTenantMatchesActor(ctx, input.tenantId)
    await assertTenantWideFeatures(ctx, input.tenantId, OTEL_EXPORT_WRITE_FEATURES)
    if (input.settings.content === 'full') {
      await assertTenantWideFeatures(ctx, input.tenantId, OTEL_EXPORT_CONTENT_WRITE_FEATURES)
      const contentError = resolveOtelExportContentError(input.settings, resolveOtelExportDeployment())
      if (contentError) throw new CrudHttpError(422, { error: contentError })
    }
    const destinationError = resolveOtelExportDestinationSettingError(input.settings, resolveOtelExportDeployment())
    if (destinationError) throw new CrudHttpError(422, { error: destinationError })
    const saved = await writeTenantConfigAtomically({
      container: ctx.container,
      moduleId: OTEL_EXPORT_CONFIG_MODULE,
      name: OTEL_EXPORT_CONFIG_NAME,
      tenantId: input.tenantId,
      resourceKind: OTEL_EXPORT_SETTINGS_RESOURCE_KIND,
      value: input.settings,
      request: ctx.request ?? null,
    })
    return attachTenantConfigBeforeSnapshot(
      { settings: input.settings, source: 'tenant' as const, updatedAt: saved.updatedAt },
      saved.before,
    )
  },
  async buildLog({ input, result, snapshots, ctx }) {
    const parsed = updateOtelExportSettingsSchema.parse(input)
    const { translate } = await resolveTranslations()
    const atomicBefore = readTenantConfigBeforeSnapshot(result)
    const undo: OtelExportSettingsUndoPayload = {
      tenantId: parsed.tenantId,
      before: atomicBefore.found ? atomicBefore.before : (snapshots.before ?? null),
      after: result.settings,
      afterUpdatedAt: result.updatedAt,
    }
    return {
      actionLabel: translate('agent_orchestrator.audit.otelExportSettings.update', 'Update OTel export settings'),
      resourceKind: OTEL_EXPORT_SETTINGS_RESOURCE_KIND,
      resourceId: parsed.tenantId,
      tenantId: parsed.tenantId,
      organizationId: ctx.auth?.orgId ?? null,
      snapshotBefore: undo.before,
      snapshotAfter: undo.after,
      payload: { undo },
    }
  },
  async authorizeReplay({ operation, ctx, logEntry }) {
    const payload = extractUndoPayload<OtelExportSettingsUndoPayload>(logEntry)
    if (!payload?.tenantId) {
      throw new CrudHttpError(400, { error: '[internal] otel export settings undo payload is missing' })
    }
    assertTenantMatchesActor(ctx, payload.tenantId)
    await assertTenantWideFeatures(ctx, payload.tenantId, OTEL_EXPORT_WRITE_FEATURES)
    const targetState = operation === 'undo'
      ? (payload.before ?? logEntry.snapshotBefore ?? null)
      : (payload.after ?? logEntry.snapshotAfter ?? null)
    const parsedTarget = readStoredSettings(targetState)
    if (requestsContentExport(targetState)) {
      await assertTenantWideFeatures(ctx, payload.tenantId, OTEL_EXPORT_CONTENT_WRITE_FEATURES)
      if (operation === 'redo' && parsedTarget) {
        const contentError = resolveOtelExportContentError(parsedTarget, resolveOtelExportDeployment())
        if (contentError) throw new CrudHttpError(422, { error: contentError })
      }
    }
    if (parsedTarget) {
      const destinationError = resolveOtelExportDestinationSettingError(parsedTarget, resolveOtelExportDeployment())
      if (destinationError) throw new CrudHttpError(422, { error: destinationError })
    }
  },
  async undo({ ctx, logEntry }) {
    const payload = extractUndoPayload<OtelExportSettingsUndoPayload>(logEntry)
    if (!payload?.tenantId) return
    assertTenantMatchesActor(ctx, payload.tenantId)
    await undoTenantConfigAtomically({
      container: ctx.container,
      moduleId: OTEL_EXPORT_CONFIG_MODULE,
      name: OTEL_EXPORT_CONFIG_NAME,
      tenantId: payload.tenantId,
      resourceKind: OTEL_EXPORT_SETTINGS_RESOURCE_KIND,
      before: payload.before ?? null,
      after: payload.after,
      afterUpdatedAt: payload.afterUpdatedAt ?? null,
    })
  },
}

registerCommand(updateOtelExportSettingsCommand)
