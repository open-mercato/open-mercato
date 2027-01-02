/**
 * `POST /api/ledger/journal-entries/:id/reverse`.
 *
 * Reverses one posted journal entry through `ledger.reverseJournalEntry`
 * (own transaction, `ledger.journal_entry.posted` after commit). The
 * reversal is dated on the database's current UTC day
 * (`readSnapshotUtcDay`, the day source of the ledger reports), so the
 * result does not depend on the time zone of the browser or the server.
 *
 * The organization is the one selected for the request
 * (`resolveOrganizationScopeForRequest(...).selectedId`), never the caller's
 * home `auth.orgId`; "All organizations" is refused with 422, because an
 * entry belongs to one organization's books.
 *
 * Idempotent in effect: the single-reversal partial unique index admits one
 * reversal per entry, so a repeated request (double click, retry) answers
 * 409 `journal_entry_already_reversed` with `reversalEntryId` of the
 * reversal that exists, never a second entry.
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { JournalEntry } from '../../../../data/entities'
import { reverseJournalEntryRequestSchema } from '../../../../data/validators'
import { readSnapshotUtcDay } from '../../../../lib/accountBalances'
import { LEDGER_ERROR_CODES, ledgerErrorCodeOf } from '../../../../lib/ledgerErrorCodes'
import { reportErrorBodySchema, reportErrorResponse, type Translate } from '../../../../lib/reportHttp'
import type { PostJournalEntryResult } from '../../../../commands/postJournalEntry'

const logger = createLogger('ledger').child({ component: 'api/journal-entries/reverse' })

export const REVERSE_FEATURE = 'ledger.entries.post'
const RESOURCE_KIND = 'ledger.journal_entry'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [REVERSE_FEATURE] },
}

interface RouteContext {
  params: Promise<{ id: string }>
}

const idSchema = z.uuid()

function notFoundResponse(translate: Translate) {
  return reportErrorResponse(
    404,
    LEDGER_ERROR_CODES.journalEntryNotFound,
    translate('ledger.errors.journalEntryNotFound', 'Journal entry not found.'),
  )
}

function invalidInputResponse(issues: z.core.$ZodIssue[], translate: Translate) {
  const details = issues.map((issue) => {
    if (issue.code === 'unrecognized_keys') {
      return {
        path: issue.path,
        message: translate('ledger.journal_entries.reverse.errors.unknownField', 'The request contains a field that is not accepted.'),
      }
    }
    const params = (issue as { params?: Record<string, unknown> }).params
    const key = typeof params?.i18nKey === 'string' ? params.i18nKey : null
    const fallback = typeof params?.i18nFallback === 'string' ? params.i18nFallback : issue.message
    return { path: issue.path, message: key ? translate(key, fallback) : issue.message }
  })
  return reportErrorResponse(
    400,
    'invalid_input',
    translate('ledger.journal_entries.reverse.errors.invalidInput', 'The reversal request is not valid.'),
    details,
  )
}

async function readJsonBody(req: Request): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await req.text()
  if (!text.trim()) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

async function findExistingReversalId(em: EntityManager, journalEntryId: string, scope: { tenantId: string; organizationId: string }) {
  const reversal = await em.findOne(
    JournalEntry,
    { ...scope, type: 'REVERSAL', referenceType: 'journal_entry', referenceId: journalEntryId },
    { fields: ['id'] },
  )
  return reversal?.id ?? null
}

export async function POST(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.sub || !auth.tenantId) {
      return reportErrorResponse(401, 'unauthorized', translate('ledger.errors.unauthorized', 'Unauthorized'))
    }

    const idResult = idSchema.safeParse((await context.params).id)
    if (!idResult.success) {
      return reportErrorResponse(
        400,
        'invalid_input',
        translate('ledger.journal_entries.reverse.errors.invalidId', 'The journal entry id is not valid.'),
      )
    }
    const journalEntryId = idResult.data

    const rawBody = await readJsonBody(req)
    if (!rawBody.ok) {
      return reportErrorResponse(
        400,
        'invalid_input',
        translate('ledger.journal_entries.reverse.errors.invalidJson', 'The request body is not valid JSON.'),
      )
    }
    const body = reverseJournalEntryRequestSchema.safeParse(rawBody.value)
    if (!body.success) return invalidInputResponse(body.error.issues, translate)

    const container = await createRequestContainer()
    const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const tenantId = organizationScope.tenantId ?? auth.tenantId
    const organizationId = organizationScope.selectedId
    if (!tenantId || !organizationId) {
      return reportErrorResponse(
        422,
        'organization_required',
        translate(
          'ledger.journal_entries.reverse.errors.organizationRequired',
          'Select one organization to reverse a journal entry. An entry belongs to the books of one organization.',
        ),
      )
    }
    if (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(organizationId)) {
      return notFoundResponse(translate)
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { userId: auth.sub, tenantId, organizationId },
      input: {
        resourceKind: RESOURCE_KIND,
        resourceId: journalEntryId,
        operation: 'update',
        mutationPayload: { id: journalEntryId, action: 'reverse' },
      },
    })
    if (!guardResult.ok) return guardResult.response

    const em = container.resolve('em') as EntityManager
    const operationDate = await readSnapshotUtcDay(em)

    const ctx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope,
      selectedOrganizationId: organizationId,
      organizationIds: organizationScope.filterIds ?? [organizationId],
      request: req,
    }

    const commandBus = container.resolve('commandBus') as CommandBus
    try {
      const { result } = await commandBus.execute<Record<string, unknown>, PostJournalEntryResult>('ledger.reverseJournalEntry', {
        input: {
          organizationId,
          tenantId,
          journalEntryId,
          operationDate,
          ...(body.data.description ? { description: body.data.description.trim() } : {}),
        },
        ctx,
      })
      await guardResult.runAfterSuccess()
      return NextResponse.json(
        {
          journalEntryId: result.journalEntryId,
          sequenceNumber: result.sequenceNumber,
          reversedEntryId: journalEntryId,
          operationDate,
        },
        { status: 201 },
      )
    } catch (err) {
      if (!isCrudHttpError(err)) throw err
      const code = ledgerErrorCodeOf(err.body)
      const message = typeof err.body?.error === 'string' ? err.body.error : translate('ledger.errors.internal', 'Internal server error')
      if (code === LEDGER_ERROR_CODES.journalEntryAlreadyReversed) {
        const reversalEntryId = await findExistingReversalId(em, journalEntryId, { tenantId, organizationId })
        return NextResponse.json({ error: code, message, reversalEntryId }, { status: 409 })
      }
      return reportErrorResponse(err.status, code ?? 'reversal_rejected', message)
    }
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('ledger.journal_entries.reverse failed', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'ledger',
      attributes: { route: 'journal-entries.reverse', errorName: err instanceof Error ? err.name : undefined },
    })
    return reportErrorResponse(500, 'internal_error', translate('ledger.errors.internal', 'Internal server error'))
  }
}

const reverseResponseSchema = z.object({
  journalEntryId: z.uuid().describe('The new REVERSAL entry'),
  sequenceNumber: z.number().int().describe('Gap-free number of the reversal in the organization'),
  reversedEntryId: z.uuid().describe('The entry that was reversed'),
  operationDate: z.string().describe('Accounting date of the reversal (YYYY-MM-DD, database UTC day)'),
})

const alreadyReversedBodySchema = reportErrorBodySchema.extend({
  reversalEntryId: z.uuid().nullable().describe('The reversal that already exists'),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Ledger',
  summary: 'Reverse a journal entry',
  pathParams: z.object({ id: z.uuid() }),
  methods: {
    POST: {
      summary: 'Reverse a posted journal entry',
      description:
        'Posts a REVERSAL entry with every line of the original inverted, dated on the database current UTC day, in the organization selected for the request. The original entry is never changed. One reversal per entry: a repeated request answers 409 with the id of the existing reversal. Requires ledger.entries.post.',
      requestBody: { contentType: 'application/json', schema: reverseJournalEntryRequestSchema },
      responses: [{ status: 201, description: 'Reversal posted', schema: reverseResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid body (invalid_input) or a reversal dated before the original (reversal_date_before_original)', schema: reportErrorBodySchema },
        { status: 401, description: 'Unauthorized', schema: reportErrorBodySchema },
        { status: 403, description: 'Missing ledger.entries.post' },
        { status: 404, description: 'No entry with that id in the selected organization (journal_entry_not_found)', schema: reportErrorBodySchema },
        { status: 409, description: 'Already reversed (journal_entry_already_reversed, with reversalEntryId) or the entry is itself a reversal (cannot_reverse_reversal)', schema: alreadyReversedBodySchema },
        { status: 422, description: 'No single selected organization (organization_required), the fiscal period of today is locked (fiscal_period_locked) or there is none (no_fiscal_period)', schema: reportErrorBodySchema },
      ],
    },
  },
}
