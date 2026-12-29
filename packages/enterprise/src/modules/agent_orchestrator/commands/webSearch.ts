import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { hasTenantWideFeatures } from '../lib/access/tenantWideAuthority'
import {
  attachTenantConfigBeforeSnapshot,
  readTenantConfigBeforeSnapshot,
  undoTenantConfigAtomically,
  writeTenantConfigAtomically,
} from '../lib/settings/tenantConfigStore'
import { invalidateWebSearchHealthCache } from '../lib/webSearch/healthCache'
import {
  WEB_SEARCH_CONFIG_MODULE,
  WEB_SEARCH_CONFIG_NAME,
  describeInstalledAdapterFields,
  isStoredDocument,
  storedSettingsSchema,
} from '../lib/webSearch/policy'
import {
  adapterOptionsCarrySecret,
  adapterSecretFields,
  runWithAdapterSecretWritePin,
} from '../lib/webSearch/secretStorage'
import {
  assertStoredAdapterOptionsSafeToMutate,
  mergeWebSearchSettingsPatch,
  redactWebSearchPatch,
  redactWebSearchSecrets,
  resolveWebSearchRegistryState,
  restoreRedactedWebSearchSecrets,
} from '../lib/webSearch/settingsWrite'

const logger = createLogger('agent_orchestrator').child({ component: 'web-search-settings' })

export const UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID = 'agent_orchestrator.webSearchSettings.update'
export const WEB_SEARCH_SETTINGS_RESOURCE_KIND = 'agent_orchestrator.web_search_settings'
export const WEB_SEARCH_WRITE_FEATURES = ['agent_orchestrator.agents.manage'] as const
export const WEB_SEARCH_CREDENTIAL_UNDO_UNAVAILABLE_CODE = 'agent_orchestrator.web_search_credential_undo_unavailable'

const updateWebSearchSettingsSchema = z.object({
  tenantId: z.string().uuid(),
  patch: storedSettingsSchema,
})

export type UpdateWebSearchSettingsCommandInput = z.input<typeof updateWebSearchSettingsSchema>

export type UpdateWebSearchSettingsCommandResult = {
  updatedAt: string
  encrypted: boolean
}

type WebSearchSettingsUndoPayload = {
  tenantId: string
  before: unknown
  after: unknown
  afterUpdatedAt?: string | null
  credentialsChanged?: boolean
}

const logSnapshot = Symbol('webSearchSettingsLogSnapshot')

type LogSnapshot = { after: unknown; credentialsChanged: boolean }

function readLogSnapshot(result: unknown): LogSnapshot | null {
  if (result && typeof result === 'object' && logSnapshot in result) {
    return (result as Record<symbol, LogSnapshot>)[logSnapshot]
  }
  return null
}

/**
 * Whether the actor may change the tenant's web-search settings: they configure
 * outbound egress and hold adapter credentials for every organization of the
 * tenant, so the write needs `agents.manage` across the whole tenant, not only
 * in the selected organization. Fails closed.
 */
export async function hasWebSearchWriteAccess(
  container: AwilixContainer,
  auth: CommandRuntimeContext['auth'],
  tenantId: string | null,
): Promise<boolean> {
  return hasTenantWideFeatures(container, auth, tenantId, WEB_SEARCH_WRITE_FEATURES)
}

async function assertWebSearchWriteAccess(ctx: CommandRuntimeContext, tenantId: string): Promise<void> {
  if (!(await hasWebSearchWriteAccess(ctx.container, ctx.auth, tenantId))) {
    throw new CrudHttpError(403, { error: '[internal] web-search settings need tenant-wide agents.manage' })
  }
}

function assertTenantMatchesActor(ctx: CommandRuntimeContext, tenantId: string): void {
  const actorTenantId = ctx.auth?.tenantId ?? null
  if (actorTenantId !== null && actorTenantId !== tenantId) {
    throw new CrudHttpError(403, { error: '[internal] web-search settings belong to another tenant' })
  }
}

async function readStoredDocument(
  container: AwilixContainer,
  tenantId: string | null,
): Promise<Record<string, unknown> | null> {
  const service = container.resolve('moduleConfigService') as {
    getScopedRecordFresh(
      moduleId: string,
      name: string,
      scope?: { tenantId?: string | null },
    ): Promise<{ value: unknown } | null>
  }
  const record = await service.getScopedRecordFresh(WEB_SEARCH_CONFIG_MODULE, WEB_SEARCH_CONFIG_NAME, { tenantId })
  return record && isStoredDocument(record.value) ? record.value : null
}

async function refuseCredentialUndo(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'agent_orchestrator.webSearch.errors.credentialUndoUnavailable',
      'This change replaced an adapter key and cannot be undone. Save the previous settings again instead.',
    ),
    code: WEB_SEARCH_CREDENTIAL_UNDO_UNAVAILABLE_CODE,
  })
}

/**
 * Saves a partial update of the tenant's web-search settings. The merge runs
 * on the tenant row read under the write lock, after the optimistic-lock check,
 * so two section saves can never lose each other's fields; a failed read fails
 * the save. Undoable: the log carries the previous document with every adapter
 * credential masked, the undo keeps the stored credentials, and a save that
 * replaced a credential refuses its undo rather than restoring a key from
 * history.
 */
export const updateWebSearchSettingsCommand: CommandHandler<
  UpdateWebSearchSettingsCommandInput,
  UpdateWebSearchSettingsCommandResult
> = {
  id: UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.manage'],
    tenantWide: true,
    canReplay: async ({ operation, ctx, logEntry }) => {
      const payload = extractUndoPayload<WebSearchSettingsUndoPayload>(logEntry)
      const tenantId = payload?.tenantId ?? logEntry.tenantId ?? null
      if (!tenantId) return false
      const actorTenantId = ctx.auth?.tenantId ?? null
      if (actorTenantId !== null && actorTenantId !== tenantId) return false
      if (!(await hasWebSearchWriteAccess(ctx.container, ctx.auth, tenantId))) return false
      if (operation === 'undo' && payload?.credentialsChanged !== false) return false
      return true
    },
  },
  async execute(rawInput, ctx) {
    const input = updateWebSearchSettingsSchema.parse(rawInput)
    assertTenantMatchesActor(ctx, input.tenantId)
    await assertWebSearchWriteAccess(ctx, input.tenantId)
    let encrypted = true
    let credentialsChanged = false
    let written: unknown = null
    const fields = adapterSecretFields(ctx.container)
    const tenantHint = await readStoredDocument(ctx.container, input.tenantId)
    let instanceDocument: Record<string, unknown> | null | undefined = tenantHint
      ? undefined
      : await readStoredDocument(ctx.container, null)
    const sealsCredentials =
      adapterOptionsCarrySecret(input.patch.adapterOptions, fields) ||
      adapterOptionsCarrySecret((tenantHint ?? instanceDocument)?.adapterOptions, fields)
    const write = () => writeTenantConfigAtomically({
      container: ctx.container,
      moduleId: WEB_SEARCH_CONFIG_MODULE,
      name: WEB_SEARCH_CONFIG_NAME,
      tenantId: input.tenantId,
      resourceKind: WEB_SEARCH_SETTINGS_RESOURCE_KIND,
      request: ctx.request ?? null,
      computeValue: async (current) => {
        const tenantDocument = current && isStoredDocument(current.value) ? current.value : null
        const merged = await mergeWebSearchSettingsPatch({
          container: ctx.container,
          tenantId: input.tenantId,
          stored:
            tenantDocument ??
            (instanceDocument === undefined
              ? (instanceDocument = await readStoredDocument(ctx.container, null))
              : instanceDocument),
          source: tenantDocument ? 'tenant' : 'instance',
          patch: input.patch,
        })
        encrypted = merged.encrypted
        credentialsChanged = merged.credentialsChanged
        written = merged.value
        return merged.value
      },
    })
    const saved = sealsCredentials
      ? await runWithAdapterSecretWritePin(ctx.container, input.tenantId, write)
      : await write()
    if (!encrypted) {
      logger.warn('Tenant data encryption is unavailable; web-search adapter credentials are stored in plaintext', {
        tenantId: input.tenantId,
      })
    }
    await invalidateWebSearchHealthCache(ctx.container, input.tenantId)
    const result = attachTenantConfigBeforeSnapshot(
      { updatedAt: saved.updatedAt, encrypted },
      redactWebSearchSecrets(saved.before, fields),
    )
    return Object.defineProperty(result, logSnapshot, {
      value: { after: redactWebSearchSecrets(written, fields), credentialsChanged } satisfies LogSnapshot,
    })
  },
  async buildLog({ input, result, ctx }) {
    const parsed = updateWebSearchSettingsSchema.parse(input)
    const { translate } = await resolveTranslations()
    const atomicBefore = readTenantConfigBeforeSnapshot(result)
    const snapshot = readLogSnapshot(result)
    const undo: WebSearchSettingsUndoPayload = {
      tenantId: parsed.tenantId,
      before: atomicBefore.found ? atomicBefore.before : null,
      after: snapshot?.after ?? null,
      afterUpdatedAt: result.updatedAt,
      credentialsChanged: snapshot?.credentialsChanged ?? true,
    }
    return {
      actionLabel: translate('agent_orchestrator.audit.webSearchSettings.update', 'Update web-search settings'),
      resourceKind: WEB_SEARCH_SETTINGS_RESOURCE_KIND,
      resourceId: parsed.tenantId,
      tenantId: parsed.tenantId,
      organizationId: ctx.auth?.orgId ?? null,
      snapshotBefore: undo.before,
      snapshotAfter: undo.after,
      redoInput: { tenantId: parsed.tenantId, patch: redactWebSearchPatch(parsed.patch, adapterSecretFields(ctx.container)) },
      payload: { undo },
    }
  },
  async authorizeReplay({ ctx, logEntry, operation }) {
    const payload = extractUndoPayload<WebSearchSettingsUndoPayload>(logEntry)
    if (!payload?.tenantId) {
      throw new CrudHttpError(400, { error: '[internal] web-search settings undo payload is missing' })
    }
    assertTenantMatchesActor(ctx, payload.tenantId)
    await assertWebSearchWriteAccess(ctx, payload.tenantId)
    if (operation === 'undo' && payload.credentialsChanged !== false) await refuseCredentialUndo()
  },
  async undo({ ctx, logEntry }) {
    const payload = extractUndoPayload<WebSearchSettingsUndoPayload>(logEntry)
    if (!payload?.tenantId) return
    assertTenantMatchesActor(ctx, payload.tenantId)
    if (payload.credentialsChanged !== false) await refuseCredentialUndo()
    const registryState = resolveWebSearchRegistryState(ctx.container)
    const beforeAdapterOptions = isStoredDocument(payload.before) ? payload.before.adapterOptions : undefined
    await assertStoredAdapterOptionsSafeToMutate(beforeAdapterOptions, registryState)
    const fields = adapterSecretFields(ctx.container)
    const describedFields = describeInstalledAdapterFields(ctx.container)
    await undoTenantConfigAtomically({
      container: ctx.container,
      moduleId: WEB_SEARCH_CONFIG_MODULE,
      name: WEB_SEARCH_CONFIG_NAME,
      tenantId: payload.tenantId,
      resourceKind: WEB_SEARCH_SETTINGS_RESOURCE_KIND,
      before: payload.before ?? null,
      after: payload.after,
      afterUpdatedAt: payload.afterUpdatedAt ?? null,
      projectCurrent: (value) => redactWebSearchSecrets(value, fields),
      restoreBefore: (before, current) => restoreRedactedWebSearchSecrets(before, current, describedFields),
    })
    await invalidateWebSearchHealthCache(ctx.container, payload.tenantId)
  },
}

registerCommand(updateWebSearchSettingsCommand)
