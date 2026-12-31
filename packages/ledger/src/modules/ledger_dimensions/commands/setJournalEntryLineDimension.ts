import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError, conflict, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { JournalEntryLineDimension } from '../data/entities'
import { FiscalPeriod, JournalEntry, JournalEntryLine } from '@open-mercato/ledger/modules/ledger/data/entities'
import { setJournalEntryLineDimensionSchema, type SetJournalEntryLineDimensionInput } from '../data/validators'

type Scope = {
  tenantId: string
  organizationId: string
}

type SetDimensionResult = {
  journalEntryLineId: string
  dimensionType: string
  writer: string
  dimensionIds: string[]
}

type SetDimensionUndoPayload = {
  journalEntryLineId: string
  dimensionType: string
  writer: string
  tenantId: string
  organizationId: string
  before: string[]
  after: string[]
}

/** The pair this command replaces rows for, plus the module claiming it. */
type PairWrite = {
  journalEntryLineId: string
  dimensionType: string
  writer: string
  dimensionIds: string[]
  expectedDimensionIds?: string[]
}

/**
 * Resolves the acting scope. With `ctx.auth` the scope is the context's own:
 * the tenant from `ctx.auth.tenantId` and the SELECTED organization
 * (`ctx.selectedOrganizationId`, else `ctx.auth.orgId` — see
 * `financial-command-implementation-checklist` item 3). An input
 * `tenantId`/`organizationId` is never used then: one that names a different
 * scope is rejected, and a context missing either part is rejected rather
 * than completed from the input.
 *
 * The input scope is read only when `ctx.auth` is absent: a `systemActor`
 * caller — `posting_rules`' `reclassify.ts` engine "posts on nobody's behalf"
 * — runs with `ctx.auth: null`, so a ctx-only scope would 404 every real call.
 * It follows the precedent of `warranty_claims`' systemActor subscriber, which
 * passes its own already-resolved scope as an explicit input field. The
 * organization falls back to `ctx.selectedOrganizationId` there, and
 * `ensureOrganizationScope` rejects an input organization that differs from it.
 */
function resolveScope(
  ctx: CommandRuntimeContext,
  input: { tenantId?: string; organizationId?: string },
  translate: TranslateWithFallbackFn,
): Scope {
  const auth = ctx.auth
  const tenantId = auth ? auth.tenantId ?? null : input.tenantId ?? null
  const organizationId = auth
    ? ctx.selectedOrganizationId ?? auth.orgId ?? null
    : input.organizationId ?? ctx.selectedOrganizationId ?? null
  if (!tenantId || !organizationId) {
    throw notFound(
      translate(
        'ledger_dimensions.errors.scopeRequired',
        'Tenant and organization context is required to change journal entry line dimensions.',
      ),
    )
  }
  if (auth) {
    const tenantDiffers = input.tenantId !== undefined && input.tenantId !== tenantId
    const organizationDiffers = input.organizationId !== undefined && input.organizationId !== organizationId
    if (tenantDiffers || organizationDiffers) throw forbidden()
  }
  return { tenantId, organizationId }
}

async function loadPairRows(
  em: EntityManager,
  journalEntryLineId: string,
  dimensionType: string,
  scope: Scope,
): Promise<JournalEntryLineDimension[]> {
  return em.find(JournalEntryLineDimension, {
    journalEntryLineId,
    dimensionType,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
}

/**
 * Check (2): `journalEntryLineId` names another row by id
 * (financial-command-implementation-checklist item 2) — loads it under the
 * caller's own tenant/organization and rejects when it does not exist, so a
 * mistyped or cross-tenant id never creates a row. A direct cross-module
 * entity read of `ledger.JournalEntryLine`, the same shipped shape `sales`
 * uses to read `catalog`'s `CatalogProduct`. Lines are append-only (never
 * soft-deleted), so there is no `deletedAt` to check.
 */
async function requireJournalEntryLine(
  em: EntityManager,
  journalEntryLineId: string,
  scope: Scope,
  translate: TranslateWithFallbackFn,
): Promise<JournalEntryLine> {
  // `ledger:journal_entry_line` carries an encrypted column
  // (`contractor_snapshot`), so the read goes through `findOneWithDecryption`
  // as root `AGENTS.md` requires for any cross-module entity read.
  const line = await findOneWithDecryption(
    em,
    JournalEntryLine,
    {
      id: journalEntryLineId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
    {},
    scope,
  )
  if (!line) {
    throw notFound(
      translate('ledger_dimensions.errors.lineNotFound', 'Journal entry line not found.'),
    )
  }
  return line
}

/**
 * Check (3): tags of a closed period are frozen. Finds the `FiscalPeriod`
 * covering the line's entry `operationDate` — the lookup and the
 * `PESSIMISTIC_READ` (`for share`) lock mode `postJournalEntry` uses
 * (`requireCoveringUnlockedFiscalPeriod`, #6340) — and rejects when no period
 * covers the date or that period `isLocked`. Must run inside the write's
 * transaction: a concurrent `lockFiscalPeriod` takes the conflicting
 * `for update` lock, so it serializes with this write instead of letting a
 * tag land in a period an operator already closed. A change to a closed
 * period's cost-centre allocation is a correcting entry with its own tags
 * (ustawa o rachunkowości art. 25 ust. 1 pkt 2, ust. 2 — see the spec's
 * Risks, "Tags changing on lines in a locked fiscal period").
 */
async function requireUnlockedPeriodForLine(
  em: EntityManager,
  line: JournalEntryLine,
  scope: Scope,
  translate: TranslateWithFallbackFn,
): Promise<void> {
  const entry = await em.findOne(JournalEntry, {
    id: line.journalEntryId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  if (!entry) {
    throw notFound(
      translate('ledger_dimensions.errors.lineNotFound', 'Journal entry line not found.'),
    )
  }
  const period = await em.findOne(
    FiscalPeriod,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      startDate: { $lte: entry.operationDate },
      endDate: { $gte: entry.operationDate },
    },
    { lockMode: LockMode.PESSIMISTIC_READ },
  )
  if (!period) {
    throw new CrudHttpError(422, {
      error: translate(
        'ledger_dimensions.errors.noFiscalPeriodForOperationDate',
        'No fiscal period covers the operation date of this journal entry, so its dimensions cannot be changed.',
      ),
    })
  }
  if (period.isLocked) {
    throw new CrudHttpError(422, {
      error: translate(
        'ledger_dimensions.errors.fiscalPeriodLocked',
        'The fiscal period covering this journal entry is locked. Post a correcting entry with its own dimensions instead.',
      ),
    })
  }
}

/**
 * Serializes concurrent writes to one `(line, dimensionType)` pair. A
 * transaction-scoped advisory lock keyed on the pair, issued through
 * `em.execute(...)` — never `em.getConnection().execute(...)`, which runs on
 * the pool client rather than the transaction's own connection (checklist
 * item 1) — and released automatically at commit/rollback. Without it two
 * deletes could both run before either insert and leave the union of both
 * sets; the unique constraint alone only prevents an identical row twice.
 */
async function lockPair(
  em: EntityManager,
  journalEntryLineId: string,
  dimensionType: string,
  scope: Scope,
): Promise<void> {
  const key = `journal_entry_line_dimensions:${scope.tenantId}:${scope.organizationId}:${journalEntryLineId}:${dimensionType}`
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [key])
}

/**
 * The ownership claim: the pair's existing rows must carry the same `writer`
 * as this call (or the pair must be untagged). A different writer is rejected
 * with a translated 409, never a silent replace.
 */
function assertWriterOwnsPair(
  existing: JournalEntryLineDimension[],
  writer: string,
  translate: TranslateWithFallbackFn,
): void {
  const foreign = existing.find((row) => row.writer !== writer)
  if (foreign) {
    throw conflict(
      translate(
        'ledger_dimensions.errors.writtenByAnotherWriter',
        'This dimension on the journal entry line is already set by another module ({writer}).',
        { writer: foreign.writer },
      ),
    )
  }
}

/**
 * Hard-deletes the current rows for the pair (scoped by tenant/org) and
 * inserts `dimensionIds` in their place with the claiming `writer`. Raw SQL
 * insert (not `em.create`/`em.persist`) so a duplicate `dimensionId` is a
 * no-op via `on conflict do nothing` against the
 * `journal_entry_line_dimensions_unique` constraint, instead of a second
 * identical row or a thrown unique violation.
 */
async function replacePairRows(em: EntityManager, write: PairWrite, scope: Scope): Promise<void> {
  await em.nativeDelete(JournalEntryLineDimension, {
    journalEntryLineId: write.journalEntryLineId,
    dimensionType: write.dimensionType,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })

  for (const dimensionId of write.dimensionIds) {
    await em.execute(
      `
        insert into journal_entry_line_dimensions
          (id, journal_entry_line_id, dimension_type, dimension_id, writer, tenant_id, organization_id, created_at)
        values
          (gen_random_uuid(), ?, ?, ?, ?, ?, ?, now())
        on conflict (journal_entry_line_id, dimension_type, dimension_id, tenant_id, organization_id)
        do nothing
      `,
      [write.journalEntryLineId, write.dimensionType, dimensionId, write.writer, scope.tenantId, scope.organizationId],
    )
  }
}

/**
 * The shared write path of `execute` and `undo`: line exists (2), covering
 * period unlocked (3), then — in the same transaction — advisory lock,
 * ownership check and delete-then-insert (4). Both callers run it inside
 * `withAtomicFlush(..., { transaction: true })`, so a failed insert rolls the
 * delete back and a rejected check leaves the rows untouched.
 *
 * `beforeWrite` runs after the advisory lock AND the ownership check, right
 * before the delete, on the transaction's own `em` — the order the spec's
 * Commands step (4) prescribes. `execute` passes `ctx.beforeTransactionalWrite`
 * there, which the command bus uses (`prepareSnapshotInsideTransaction`) to
 * run `prepare`, so the undo `before` state is read under the lock and cannot
 * be overtaken by a concurrent write to the same pair, and a write another
 * writer owns is rejected before any snapshot is taken.
 */
async function applyPairWrite(
  em: EntityManager,
  write: PairWrite,
  scope: Scope,
  translate: TranslateWithFallbackFn,
  beforeWrite?: (em: EntityManager) => Promise<void>,
): Promise<void> {
  const line = await requireJournalEntryLine(em, write.journalEntryLineId, scope, translate)
  await requireUnlockedPeriodForLine(em, line, scope, translate)
  const storedScope = { tenantId: line.tenantId, organizationId: line.organizationId }
  await lockPair(em, line.id, write.dimensionType, storedScope)
  const existing = await loadPairRows(em, line.id, write.dimensionType, storedScope)
  assertWriterOwnsPair(existing, write.writer, translate)
  if (write.expectedDimensionIds) {
    const expected = new Set(write.expectedDimensionIds)
    if (expected.size !== existing.length || existing.some((row) => !expected.has(row.dimensionId))) {
      throw conflict(translate('ledger_dimensions.errors.assignmentChanged', 'The assignment has changed since this action. Undo the newer change first.'))
    }
  }
  await beforeWrite?.(em)
  await replacePairRows(em, { ...write, journalEntryLineId: line.id }, storedScope)
}

const setJournalEntryLineDimensionCommand: CommandHandler<SetJournalEntryLineDimensionInput, SetDimensionResult> = {
  id: 'ledger_dimensions.dimensions.set',
  replayAuthorization: { deny: true },
  prepareSnapshotInsideTransaction: true,

  async prepare(rawInput, ctx) {
    const parsed = setJournalEntryLineDimensionSchema.parse(rawInput)
    const { translate } = await resolveTranslations()
    const scope = resolveScope(ctx, parsed, translate)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    const rows = await loadPairRows(em, parsed.journalEntryLineId, parsed.dimensionType, scope)
    return { before: rows.map((row) => row.dimensionId) }
  },

  async execute(rawInput, ctx) {
    const parsed = setJournalEntryLineDimensionSchema.parse(rawInput)
    const { translate } = await resolveTranslations()
    const scope = resolveScope(ctx, parsed, translate)
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)

    // A caller that composes this command into its own transaction passes
    // `ctx.transactionalEm`; withAtomicFlush then joins that transaction.
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    await withAtomicFlush(
      em,
      [
        async () => {
          await applyPairWrite(em, parsed, scope, translate, async (lockedEm) => {
            // The spec passes the parsed input (Commands step 4), so `prepare`
            // sees the same normalized payload `execute` validated.
            await ctx.beforeTransactionalWrite?.(lockedEm, parsed)
          })
        },
      ],
      { transaction: true },
    )

    return {
      journalEntryLineId: parsed.journalEntryLineId,
      dimensionType: parsed.dimensionType,
      writer: parsed.writer,
      dimensionIds: parsed.dimensionIds,
    }
  },

  buildLog: async ({ input, result, snapshots, ctx }) => {
    const { translate } = await resolveTranslations()
    const { tenantId, organizationId } = resolveScope(ctx, input, translate)
    const scope = { tenantId: tenantId.toLowerCase(), organizationId: organizationId.toLowerCase() }
    const before = (snapshots.before as string[] | undefined) ?? []
    return {
      actionLabel: translate('ledger_dimensions.audit.set', 'Set journal entry line dimension'),
      resourceKind: 'ledger_dimensions.dimension',
      resourceId: `${result.journalEntryLineId}:${result.dimensionType}`,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      payload: {
        undo: {
          journalEntryLineId: result.journalEntryLineId,
          dimensionType: result.dimensionType,
          writer: result.writer,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          before,
          after: result.dimensionIds,
        } satisfies SetDimensionUndoPayload,
      },
    }
  },

  /**
   * Restores the `before` rows for the pair under the same `writer` that made
   * the change, re-running the same checks as `execute`: an undo for a line
   * in a locked (or missing) period, or over rows another writer has since
   * claimed, is rejected — the freeze applies to undo exactly as to a write.
   * The payload's scope must be one the undoing context may act in, checked
   * with the same `ensureTenantScope`/`ensureOrganizationScope` as `execute`.
   */
  undo: async ({ ctx, logEntry }) => {
    const payload = extractUndoPayload<SetDimensionUndoPayload>(logEntry)
    if (!payload) return
    ensureTenantScope(ctx, payload.tenantId)
    ensureOrganizationScope(ctx, payload.organizationId)
    const { translate } = await resolveTranslations()
    // A caller that composes this command into its own transaction passes
    // `ctx.transactionalEm`; withAtomicFlush then joins that transaction.
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const scope: Scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }

    await withAtomicFlush(
      em,
      [
        async () => {
          await applyPairWrite(
            em,
            {
              journalEntryLineId: payload.journalEntryLineId,
              dimensionType: payload.dimensionType,
              writer: payload.writer,
              dimensionIds: payload.before,
              expectedDimensionIds: payload.after,
            },
            scope,
            translate,
          )
        },
      ],
      { transaction: true },
    )
  },
}

registerCommand(setJournalEntryLineDimensionCommand)

export { setJournalEntryLineDimensionCommand }
