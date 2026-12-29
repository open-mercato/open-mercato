import { z } from 'zod'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { ChannelAdapterRegistry } from '../lib/registry'
import {
  createConnectedChannelRow,
  MailboxAlreadyConnectedError,
} from '../lib/connect-channel'
import { ChannelRevocationInProgressError } from '../lib/credential-revocation-fence'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { persistChannelCredentials, type ChannelCredentialsService } from '../lib/channel-credentials'
import { emitCommunicationChannelsEvent } from '../events'

const logger = createLogger('communication_channels').child({ component: 'connect-credential-channel' })

const connectCredentialChannelSchema = z.object({
  providerKey: z.string().min(1).max(64),
  displayName: z.string().min(1).max(255),
  /** Provider-specific credential fields — opaque to the hub; the adapter validates. */
  credentials: z.record(z.string(), z.unknown()),
  /** Optional polling interval (seconds) — set when adapter is polling-based. */
  pollIntervalSeconds: z.number().int().positive().max(86_400).optional(),
  /**
   * Connecting user. `null` for tenant-wide (admin-connected) channels whose
   * provider declares `channelScope: 'tenant'` (push: FCM/APNs/Expo) — the
   * resulting channel + credentials are stored with `user_id = NULL`.
   */
  userId: z.string().uuid().nullable(),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().nullable(),
  }),
})

export type ConnectCredentialChannelInput = z.infer<typeof connectCredentialChannelSchema>

export type ConnectCredentialChannelResult =
  | { status: 'connected'; channelId: string; externalIdentifier: string | null }
  | { status: 'validation_failed'; errors: Record<string, string>; errorCodes?: Record<string, string> }
  | { status: 'no_adapter'; reason: string }
  | { status: 'duplicate_mailbox'; externalIdentifier: string; existingProviderKey: string }
  | { status: 'revocation_in_progress'; reason: string }
  | { status: 'wrong_scope_for_route'; providerKey: string }

export const COMMUNICATION_CHANNELS_CONNECT_CREDENTIAL_CHANNEL_COMMAND_ID =
  'communication_channels.channel.connect_credential'

type CredentialsServiceLike = Pick<ChannelCredentialsService, 'saveInstance'> & {
  save?: (
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<string | void>
}

/**
 * Connect a credential-based channel (IMAP, push providers, and future basic-auth
 * providers).
 *
 * Flow:
 *   1. Resolve the adapter for `providerKey`.
 *   2. Decide scope: `adapter.channelScope === 'tenant'` → the channel + credentials
 *      are stored with `user_id = NULL` (one shared channel per tenant, e.g. push
 *      FCM/APNs/Expo); otherwise they are stored under the connecting `userId`.
 *   3. Call `adapter.validateCredentials?` — adapters that don't implement it
 *      are accepted optimistically (the hub trusts the adapter to fail on first
 *      use). Adapters with the method return field-level errors via Zod-like
 *      `{ ok: false, errors: { fieldName: 'message' } }`; we forward those to
 *      the caller for `createCrudFormError`.
 *   4. Persist the credentials encrypted via `integrationCredentialsService.save?` if available.
 *   5. Create the `CommunicationChannel` row with the effective `userId`,
 *      `status = 'connected'`, and the adapter's declared capabilities snapshot.
 *
 * The per-user route binds `userId` from the authenticated session; the tenant
 * route passes `userId: null`. Either way the command re-derives the effective
 * scope from the adapter, so a tenant provider is never stamped per-user.
 */
const connectCredentialChannelCommand: CommandHandler<
  ConnectCredentialChannelInput,
  ConnectCredentialChannelResult
> = {
  id: COMMUNICATION_CHANNELS_CONNECT_CREDENTIAL_CHANNEL_COMMAND_ID,
  async execute(rawInput, ctx) {
    const input = connectCredentialChannelSchema.parse(rawInput) as ConnectCredentialChannelInput
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const adapterRegistry = ctx.container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry
    const adapter = adapterRegistry.get(input.providerKey)
    if (!adapter) {
      return {
        status: 'no_adapter',
        reason: `No adapter registered for provider '${input.providerKey}'`,
      }
    }

    // Tenant-wide providers (push: FCM/APNs/Expo) store one shared channel +
    // credential row per tenant with `user_id = NULL`; per-user providers
    // (Gmail/IMAP) keep the connecting user's id.
    //
    // SECURITY: a tenant-scoped provider must only be connected through the
    // admin-gated tenant route (which passes `userId: null`). If it arrives with
    // a non-null `userId` it came from the per-user route (feature
    // `connect_user_channel`, granted to manager/employee) — refuse rather than
    // silently minting a privileged tenant-wide channel that bypasses the
    // admin-only `connect_tenant_channel` gate. The tenant route passes
    // `userId: null`, so legitimate tenant connects still pass.
    const tenantScoped = adapter.channelScope === 'tenant'
    if (tenantScoped && input.userId !== null) {
      return { status: 'wrong_scope_for_route', providerKey: input.providerKey }
    }
    const effectiveUserId = tenantScoped ? null : input.userId

    // Optional credential validation.
    let adapterIdentifier: string | null = null
    let initialChannelState: Record<string, unknown> | undefined
    if (typeof adapter.validateCredentials === 'function') {
      const validation = await adapter.validateCredentials({
        providerKey: input.providerKey,
        credentials: input.credentials,
        scope: {
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? input.scope.tenantId,
        },
      })
      if (!validation.ok) {
        return {
          status: 'validation_failed',
          errors: validation.errors ?? { _form: 'Credential validation failed' },
          errorCodes: validation.errorCodes,
        }
      }
      if (typeof validation.externalIdentifier === 'string' && validation.externalIdentifier.length > 0) {
        adapterIdentifier = validation.externalIdentifier
      }
      initialChannelState = validation.initialChannelState
    }

    // Persist credentials best-effort.
    let credentialsService: CredentialsServiceLike | null = null
    try {
      credentialsService = ctx.container.resolve('integrationCredentialsService') as CredentialsServiceLike
    } catch {
      credentialsService = null
    }
    // Arg order MUST be (integrationId, credentials, scope) — matches the real
    // CredentialsService signature. The legacy reversed order swapped the scope
    // object into the credentials field; see review C1 (2026-05-26).
    //
    // `scope.userId` is set so the credentials service writes a per-user row.
    // Without this, two users on the same tenant share one credentials row
    // (see review R2-C1 / N1, 2026-05-26). Tenant-wide providers pass `null`
    // here so the service writes/reads the shared `user_id = NULL` row (same
    // pattern as Stripe/Akeneo tenant-wide credentials).
    //
    // `organizationId` for tenant scope is pinned to `tenantId` (not the
    // connecting admin's selected org). The channel dedup/heal is org-agnostic
    // (index + heal key ignore org) and the channel row is stored with
    // `organization_id = NULL`, so push-delivery resolves credentials at
    // `channel.organizationId ?? tenantId` = `tenantId`. Pinning the write to the
    // same key keeps a cross-org reconnect (e.g. key rotation from another org)
    // overwriting the one credential row the delivery path actually reads, rather
    // than orphaning it under a per-org key.
    const credentialsScope = {
      tenantId: input.scope.tenantId,
      organizationId: tenantScoped
        ? input.scope.tenantId
        : input.scope.organizationId ?? input.scope.tenantId,
      userId: effectiveUserId,
    }
    const integrationsAvailable = !hasEnabledModulesRegistry() || isModuleEnabled('integrations')
    let userCredentialsRef: string | null = null
    const persistUserCredentials = effectiveUserId
      ? async (target: { channelId: string; organizationId: string | null; em: EntityManager }) =>
          (userCredentialsRef = await persistChannelCredentials(integrationsAvailable ? credentialsService : null, {
            providerKey: input.providerKey,
            channelId: target.channelId,
            em: target.em,
            credentials: { ...input.credentials, userId: effectiveUserId },
            scope: { ...credentialsScope, organizationId: target.organizationId ?? input.scope.tenantId },
          }))
      : undefined
    let credentialsRefId: string | null = null
    let credentialsPersisted = false
    if (!effectiveUserId && credentialsService?.save) {
      try {
        await credentialsService.save(
          `channel_${input.providerKey}`,
          input.credentials,
          credentialsScope,
        )
        credentialsPersisted = true
      } catch (err) {
        logger.warn('credentials persist failed for provider', { providerKey: input.providerKey, err })
      }
      // Resolve the saved row id so we can link channel.credentialsRef. Best-effort.
      if (credentialsPersisted && integrationsAvailable) {
        try {
          const { IntegrationCredentials } = await import(
            '@open-mercato/core/modules/integrations/data/entities'
          )
          const { findOneWithDecryption } = await import(
            '@open-mercato/shared/lib/encryption/find'
          )
          const row = await findOneWithDecryption(
            em,
            IntegrationCredentials,
            {
              integrationId: `channel_${input.providerKey}`,
              tenantId: credentialsScope.tenantId,
              organizationId: credentialsScope.organizationId,
              userId: credentialsScope.userId,
              deletedAt: null,
            },
            undefined,
            credentialsScope,
          )
          credentialsRefId = (row as { id?: string } | null)?.id ?? null
        } catch {
          credentialsRefId = null
        }
      }
    }

    // Mailbox identity for this channel: the email address. IMAP/SMTP credentials
    // carry it as `fromAddress`; other credential providers may use `username` or
    // `email`. Normalize emails to lowercase so the cross-provider duplicate guard
    // and the per-(tenant,user,provider,mailbox) heal index match canonically.
    // An identity the adapter reported during validation wins: providers such as
    // Discord have no email-shaped key, and without it every reconnect inserted a
    // duplicate row instead of healing the existing one (#4977).
    const credBag = input.credentials as Record<string, unknown>
    const rawIdentifier =
      adapterIdentifier ??
      (typeof credBag.username === 'string' && credBag.username.length > 0 ? credBag.username : null) ??
      (typeof credBag.email === 'string' && credBag.email.length > 0 ? credBag.email : null) ??
      (typeof credBag.fromAddress === 'string' && credBag.fromAddress.length > 0
        ? credBag.fromAddress
        : null)
    const externalIdentifier =
      rawIdentifier && rawIdentifier.includes('@') ? rawIdentifier.toLowerCase() : rawIdentifier

    // Fail-safe: if credentials persistence failed (no `credentialsRef`), the
    // channel is created in `requires_reauth` + isActive=false so workers
    // don't poll a channel that has no usable credentials. The user can
    // reconnect to recover (see review R2-H4 / F6, 2026-05-26).
    let channel
    try {
      channel = await createConnectedChannelRow({
        em,
        adapter,
        providerKey: input.providerKey,
        displayName: input.displayName,
        externalIdentifier,
        credentialsRefId,
        persistCredentials: persistUserCredentials,
        userId: effectiveUserId,
        // Tenant-wide channels store `organization_id = NULL` (truly tenant-scoped,
        // matching the entity's `user_id NULL` semantics) so the org-agnostic heal
        // key stays stable across orgs and delivery reads creds at `?? tenantId`.
        scope: {
          tenantId: input.scope.tenantId,
          organizationId: tenantScoped ? null : input.scope.organizationId ?? null,
        },
        pollIntervalSeconds: input.pollIntervalSeconds,
        adoptUnidentifiedChannel: adapterIdentifier !== null,
        initialChannelState,
      })
    } catch (err) {
      // Same mailbox already connected via another provider — reject so we don't
      // create a second channel that double-ingests every message.
      if (err instanceof MailboxAlreadyConnectedError) {
        return {
          status: 'duplicate_mailbox',
          externalIdentifier: err.externalIdentifier,
          existingProviderKey: err.existingProviderKey,
        }
      }
      if (err instanceof ChannelRevocationInProgressError) {
        return {
          status: 'revocation_in_progress',
          reason: err.message,
        }
      }
      throw err
    }

    if (channel.status === 'connected') {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.connected',
        {
          channelId: channel.id,
          providerKey: channel.providerKey,
          channelType: channel.channelType,
          userId: channel.userId ?? null,
          tenantId: input.scope.tenantId,
          organizationId: channel.organizationId ?? null,
        },
        { persistent: true },
      )
    } else if (channel.status === 'requires_reauth') {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.requires_reauth',
        {
          channelId: channel.id,
          providerKey: channel.providerKey,
          channelType: channel.channelType,
          reason: channel.lastError ?? 'credentials_persist_failed',
          tenantId: input.scope.tenantId,
          organizationId: channel.organizationId ?? null,
        },
        { persistent: true },
      )
    }

    // Spec C § Phase C5 — best-effort push registration for providers that
    // support it (Gmail). Failures persist as `pushStatus='failed'`
    // on the channel state but do NOT fail the connect — polling fallback
    // covers the channel until the operator clicks "Re-register push".
    // Imported lazily to avoid a circular module load (push-register reads
    // the channel adapter registry, which is initialised after this module).
    if ((userCredentialsRef ?? credentialsRefId) && input.userId) {
      const adapterSupportsPush =
        typeof adapter.registerPush === 'function' && typeof adapter.unregisterPush === 'function'
      const organizationId = input.scope.organizationId
      const pushUrlAllowed =
        typeof adapter.resolvePushNotificationUrl !== 'function' ||
        (organizationId
          ? adapter.resolvePushNotificationUrl({
              scope: { tenantId: input.scope.tenantId, organizationId },
            }) !== null
          : false)
      if (adapterSupportsPush && organizationId && pushUrlAllowed) {
        try {
          const { pushRegister } = await import('./push-register')
          await pushRegister({
            container: ctx.container,
            scope: {
              tenantId: input.scope.tenantId,
              organizationId,
              userId: input.userId,
            },
            input: { channelId: channel.id },
          })
        } catch (err) {
          // Never fail the connect on push errors — operator can manually
          // re-register via the dedicated route. Log + continue.
          logger.warn('best-effort pushRegister failed for channel', { channelId: channel.id, err })
        }
      }
    }

    return { status: 'connected', channelId: channel.id, externalIdentifier }
  },
}

registerCommand(connectCredentialChannelCommand)

export default connectCredentialChannelCommand
