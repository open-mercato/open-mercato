import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { guardInboxMutation } from '../mutation'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { updateSettingsSchema } from '../../data/validators'
import { resolveRequestContext, handleRouteError } from '../routeHelpers'
import { ensureInboxSettings } from '../../lib/ensure-settings'
import {
  resolveCache,
  createSettingsCacheKey,
  createSettingsCacheTag,
  invalidateSettingsCache,
  SETTINGS_CACHE_TTL_MS,
} from '../../lib/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'settings' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['inbox_ops.settings.manage'] },
  PATCH: { requireAuth: true, requireFeatures: ['inbox_ops.settings.manage'] },
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const cache = resolveCache(ctx.container)
    const cacheKey = `${createSettingsCacheKey(ctx.tenantId)}:${ctx.organizationId}`

    if (cache) {
      const cached = await runWithCacheTenant(ctx.tenantId, () => cache.get(cacheKey))
      if (cached) {
        return NextResponse.json(cached)
      }
    }

    const { settings } = await ensureInboxSettings(ctx.em, ctx.scope)

    const responseBody = {
      settings: {
        id: settings.id,
        inboxAddress: settings.inboxAddress,
        isActive: settings.isActive,
        workingLanguage: settings.workingLanguage,
        // Surface only whether a per-tenant secret exists — never the value.
        webhookSecretSet: Boolean(settings.webhookSecret),
        updatedAt: settings.updatedAt instanceof Date ? settings.updatedAt.toISOString() : (settings.updatedAt ?? null),
      },
    }

    if (cache) {
      const tag = createSettingsCacheTag(ctx.tenantId)
      try {
        await runWithCacheTenant(ctx.tenantId, () =>
          cache.set(cacheKey, responseBody, { ttl: SETTINGS_CACHE_TTL_MS, tags: [tag] }),
        )
      } catch (err) {
        logger.warn('Failed to set cache', { err })
      }
    }

    return NextResponse.json(responseBody)
  } catch (err) {
    return handleRouteError(err, 'load settings')
  }
}

export async function PATCH(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)

    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const parsed = updateSettingsSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request', details: parsed.error.issues }, { status: 400 })
    }

    const { em: settingsEm, settings } = await ensureInboxSettings(ctx.em, ctx.scope)

    const guard = await guardInboxMutation(req, ctx, 'inbox_settings', settings.id, 'update')
    if (!guard.ok) return guard.response
    // Optimistic lock: refuse a stale overwrite when two tabs edit the same inbox
    // settings record. Strictly additive — a no-op without the expected-version header.
    try {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'inbox_ops.settings',
        resourceId: settings.id,
        current: settings.updatedAt ?? null,
        request: req,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }

    if (parsed.data.workingLanguage !== undefined) {
      settings.workingLanguage = parsed.data.workingLanguage
    }
    if (parsed.data.isActive !== undefined) {
      settings.isActive = parsed.data.isActive
    }
    if (parsed.data.webhookSecret !== undefined) {
      // Empty/null clears the per-tenant secret (reverts to the global key).
      settings.webhookSecret = parsed.data.webhookSecret ? parsed.data.webhookSecret : null
    }

    // Flush through `settingsEm` — after a concurrent-bootstrap recovery this
    // is a clean fork, not `ctx.em`, whose unit of work would otherwise retry
    // the losing insert.
    await settingsEm.flush()
    if (parsed.data.webhookSecret !== undefined) {
      const audit = tryResolve<ActionLogService>(ctx.container, 'actionLogService')
      await audit?.log({
        ...ctx.scope, actorUserId: ctx.userId, commandId: 'inbox_ops.settings.webhook_secret_changed',
        resourceKind: 'inbox_ops:inbox_settings', resourceId: settings.id,
        commandPayload: { configured: Boolean(settings.webhookSecret) },
      }, settingsEm)
    }

    await guard.runAfterSuccess()
    const cache = resolveCache(ctx.container)
    await runWithCacheTenant(ctx.tenantId, () => invalidateSettingsCache(cache, ctx.tenantId))

    return NextResponse.json({
      ok: true,
      settings: {
        id: settings.id,
        inboxAddress: settings.inboxAddress,
        isActive: settings.isActive,
        workingLanguage: settings.workingLanguage,
        webhookSecretSet: Boolean(settings.webhookSecret),
        updatedAt: settings.updatedAt instanceof Date ? settings.updatedAt.toISOString() : (settings.updatedAt ?? null),
      },
    })
  } catch (err) {
    return handleRouteError(err, 'update settings')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Settings',
  methods: {
    GET: {
      summary: 'Get tenant inbox configuration',
      description: 'Returns the forwarding address and configuration for this tenant',
      responses: [
        { status: 200, description: 'Inbox settings' },
      ],
    },
    PATCH: {
      summary: 'Update tenant inbox configuration',
      description: 'Updates working language and/or active status',
      responses: [
        { status: 200, description: 'Updated settings' },
      ],
    },
  },
}
