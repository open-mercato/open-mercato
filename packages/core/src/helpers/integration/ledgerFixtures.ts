import { expect, type APIRequestContext } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { apiRequest } from './api';
import { expectId, readJsonSafe } from './generalFixtures';
import { withClient } from './dbFixtures';

/**
 * Fixtures for the `ledger` module's integration tests.
 *
 * `postJournalEntry`/`reverseJournalEntry` have no HTTP route in Phase 1 — see
 * `.ai/specs/2026-08-18-general-ledger-core-engine.md`, API Contracts:
 * "No POST/PUT/DELETE on this route — posting only happens through
 * postJournalEntry/reverseJournalEntry", and Design decisions: "every posting
 * in Phase 1 comes from postJournalEntry called programmatically by a
 * downstream integration". A `JournalEntry` fixture therefore cannot be
 * created through the API the way a currency or fiscal period can, so
 * `seedJournalEntryInDb` inserts it (and its balanced lines) directly via
 * `pg`, inside one explicit transaction — the same rationale `dbFixtures.ts`
 * documents for entities with no create-via-API path. This does not exercise
 * `postJournalEntry` itself (that's the module's own Jest unit suite and
 * the Cucumber BDD scenarios); it only seeds rows for
 * `GET /api/ledger/journal-entries` to read back.
 */

export async function createFiscalPeriodFixture(
  request: APIRequestContext,
  token: string,
  input: { organizationId: string; tenantId: string; startDate: string; endDate: string },
  opts: { headers?: Record<string, string> } = {},
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/ledger/fiscal-periods', {
    token,
    data: input,
    headers: opts.headers,
  });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), `Failed to create fiscal period fixture: ${response.status()} ${JSON.stringify(body)}`).toBe(201);
  return expectId(body?.id, 'Fiscal period creation response should include id');
}

export async function getFiscalPeriod(
  request: APIRequestContext,
  token: string,
  id: string,
  opts: { headers?: Record<string, string> } = {},
): Promise<{ id: string; isLocked: boolean; updatedAt: string | null }> {
  const response = await apiRequest(request, 'GET', `/api/ledger/fiscal-periods?id=${encodeURIComponent(id)}`, {
    token,
    headers: opts.headers,
  });
  expect(response.status(), `GET fiscal-periods?id=${id} should return 200`).toBe(200);
  const body = (await response.json()) as { items?: Array<{ id: string; isLocked: boolean; updatedAt: string | null }> };
  const item = (body.items ?? [])[0];
  expect(item, `fiscal period ${id} should be returned`).toBeTruthy();
  return item as { id: string; isLocked: boolean; updatedAt: string | null };
}

export async function createAccountTypeFixture(
  request: APIRequestContext,
  token: string,
  input: {
    organizationId: string;
    tenantId: string;
    number: string;
    name: string;
    normalBalance: 'DEBIT' | 'CREDIT';
    accountGroupId?: string;
  },
  opts: { headers?: Record<string, string> } = {},
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/ledger/account-types', {
    token,
    data: input,
    headers: opts.headers,
  });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), `Failed to create ledger account type fixture: ${response.status()} ${JSON.stringify(body)}`).toBe(201);
  return expectId(body?.id, 'Ledger account type creation response should include id');
}

/**
 * Mints an `Idempotency-Key` (`<epoch>.<issue date>.<random>`) for the
 * organization selected by `headers`, from `GET /api/ledger/idempotency`.
 */
export async function mintLedgerIdempotencyKey(
  request: APIRequestContext,
  token: string,
  headers?: Record<string, string>,
): Promise<string> {
  const response = await apiRequest(request, 'GET', '/api/ledger/idempotency', { token, headers });
  const body = await readJsonSafe<{ epoch?: string; issueDate?: string }>(response);
  expect(response.status(), `Failed to read ledger idempotency parameters: ${response.status()} ${JSON.stringify(body)}`).toBe(200);
  return `${body?.epoch}.${body?.issueDate}.${randomBytes(16).toString('base64url')}`;
}

export async function createAccountFixture(
  request: APIRequestContext,
  token: string,
  input: { organizationId: string; tenantId: string; number: string; accountTypeId: string; description?: string },
  opts: { headers?: Record<string, string> } = {},
): Promise<string> {
  // An account-create caller: it always sends an Idempotency-Key, so it keeps
  // working after the organization switches to required keys.
  const idempotencyKey = await mintLedgerIdempotencyKey(request, token, opts.headers);
  const response = await apiRequest(request, 'POST', '/api/ledger/accounts', {
    token,
    data: input,
    headers: { ...(opts.headers ?? {}), 'Idempotency-Key': idempotencyKey },
  });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), `Failed to create ledger account fixture: ${response.status()} ${JSON.stringify(body)}`).toBe(201);
  return expectId(body?.id, 'Ledger account creation response should include id');
}

export type SeedJournalEntryLine = {
  accountId: string;
  debit: string;
  credit: string;
  originalCurrency?: { currencyId: string; exchangeRate: string; amountCurrency: string };
};

export type SeedJournalEntryInput = {
  organizationId: string;
  tenantId: string;
  currencyId: string;
  operationDate: string; // YYYY-MM-DD
  lines: SeedJournalEntryLine[];
  sequenceNumber?: number;
  description?: string;
  type?: 'NORMAL' | 'OPENING' | 'CLOSING' | 'REVERSAL';
  referenceType?: string | null;
  referenceId?: string | null;
};

/**
 * Inserts a `JournalEntry` + its `JournalEntryLine` rows directly in Postgres,
 * inside one explicit transaction, so the deferred `journal_entry_line_balanced`
 * constraint trigger (checked at COMMIT, not per-row) sees the fully-balanced
 * set of lines rather than rejecting the first row in isolation. Callers are
 * responsible for passing lines that actually balance (sum(debit) ==
 * sum(credit)) — this fixture does not validate that itself, unlike the real
 * `postJournalEntry` command.
 *
 * No matching delete helper: both tables are append-only
 * (`journal_entries_append_only` / `journal_entry_lines_append_only` block
 * UPDATE/DELETE), and an earlier version of this fixture removed a seeded
 * entry by disabling those triggers with `ALTER TABLE ... DISABLE TRIGGER` —
 * an ACCESS EXCLUSIVE lock on both tables that serializes every other ledger
 * spec running in parallel against the same database. Callers instead leave
 * the seeded rows in place and delete the throwaway organization they were
 * seeded under (`deleteOrganizationIfExists` — same convention this module's
 * fiscal-period fixtures already use, since `FiscalPeriod` has no delete
 * route either): every real query scopes by `organizationId`, so rows left
 * behind under a deleted organization are simply never read again.
 */
export async function seedJournalEntryInDb(
  input: SeedJournalEntryInput,
  opts: {
    /**
     * Take `for share` on these account rows right after `begin`, the first thing
     * `postJournalEntry` does with the accounts it posts to.
     */
    lockAccountIds?: string[];
    /**
     * Runs after the rows are inserted and before COMMIT, so a spec can act while a
     * posting is in flight: its locks are held and its lines are not yet visible.
     */
    whileOpen?: () => Promise<void>;
  } = {},
): Promise<string> {
  const entryId = randomUUID();
  const sequenceNumber = input.sequenceNumber ?? Date.now();
  return withClient(async (client) => {
    await client.query('begin');
    try {
      if (opts.lockAccountIds?.length) {
        await client.query('select id from ledger_accounts where id = any($1::uuid[]) order by id for share', [
          opts.lockAccountIds,
        ]);
      }
      await client.query(
        `insert into journal_entries
           (id, organization_id, tenant_id, sequence_number, posted_at, operation_date,
            document_type, document_number, document_date, description, type,
            currency_id, exchange_rate, reference_type, reference_id)
         values ($1, $2, $3, $4, now(), $5, null, null, null, $6, $7, $8, null, $9, $10)`,
        [
          entryId,
          input.organizationId,
          input.tenantId,
          sequenceNumber,
          input.operationDate,
          input.description ?? 'QA seeded journal entry',
          input.type ?? 'NORMAL',
          input.currencyId,
          input.referenceType ?? null,
          input.referenceId ?? null,
        ],
      );
      for (const line of input.lines) {
        await client.query(
          `insert into journal_entry_lines
             (id, organization_id, tenant_id, journal_entry_id, account_id, debit, credit,
              currency_id, exchange_rate, amount_currency, contractor_snapshot)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10, $6::numeric + $7::numeric), null)`,
          [
            randomUUID(), input.organizationId, input.tenantId, entryId, line.accountId, line.debit, line.credit,
            line.originalCurrency?.currencyId ?? input.currencyId,
            line.originalCurrency?.exchangeRate ?? '1',
            line.originalCurrency?.amountCurrency ?? null,
          ],
        );
      }
      await opts.whileOpen?.();
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    }
    return entryId;
  });
}

/**
 * Inserts a `LedgerAccountGroup` row directly in Postgres. Groups are
 * system-seeded reference data with no create route (`api/account-groups` is
 * read-only), and a throwaway organization created by a spec does not get the
 * seeded Polish groups, so a spec that needs a PL group (the numbering rule
 * only applies to those) seeds one for its own organization. The row is left
 * behind and goes away with the throwaway organization's scope.
 */
export async function seedAccountGroupInDb(input: {
  organizationId: string;
  tenantId: string;
  code: string;
  name: string;
  jurisdiction?: string;
}): Promise<string> {
  const id = randomUUID();
  await withClient(async (client) => {
    await client.query(
      `insert into ledger_account_groups (id, organization_id, tenant_id, jurisdiction, code, name, created_at)
       values ($1, $2, $3, $4, $5, $6, now())`,
      [id, input.organizationId, input.tenantId, input.jurisdiction ?? 'PL', input.code, input.name],
    );
  });
  return id;
}

/**
 * Sets the per-scope ledger state (`ledger_scope_states`) directly, the way the
 * `mercato ledger idempotency-cutover` / `bump-epoch` CLI commands do. With
 * `idempotencyKeyRequired: true` the reports are enabled and keyless account
 * creates are refused with 428.
 */
export async function setLedgerScopeStateInDb(input: {
  tenantId: string;
  organizationId: string;
  idempotencyKeyRequired?: boolean;
  bumpEpoch?: boolean;
  bumpReportRevision?: boolean;
  /**
   * Records the scope's current single live base currency as the base its
   * postings are fenced to — what `postJournalEntry` does on a first posting
   * and `mercato ledger attest-base-currency` does for older history.
   * `seedJournalEntryInDb` bypasses `postJournalEntry`, so specs that seed
   * postings and read reports set this.
   */
  attestBaseCurrency?: boolean;
}): Promise<{ idempotencyEpoch: string; reportRevision: string; idempotencyKeyRequired: boolean }> {
  if (input.attestBaseCurrency) {
    await withClient((client) => client.query(
      `insert into ledger_scope_states (tenant_id, organization_id, posting_base_currency_id, base_currency_attested_at, created_at, updated_at)
            select $1, $2, (select id from currencies where tenant_id = $1 and organization_id = $2 and is_base = true and deleted_at is null), now(), now(), now()
       on conflict (tenant_id, organization_id) do update set
         posting_base_currency_id = excluded.posting_base_currency_id,
         base_currency_attested_at = now(),
         updated_at = now()`,
      [input.tenantId, input.organizationId],
    ));
  }
  return withClient(async (client) => {
    const result = await client.query<{ idempotency_epoch: string; report_revision: string; idempotency_key_required: boolean }>(
      `insert into ledger_scope_states (tenant_id, organization_id, idempotency_epoch, report_revision, idempotency_key_required, key_required_since, created_at, updated_at)
            values ($1, $2, 1, 0, coalesce($3, false), case when coalesce($3, false) then now() else null end, now(), now())
       on conflict (tenant_id, organization_id) do update set
         idempotency_key_required = coalesce($3, ledger_scope_states.idempotency_key_required),
         idempotency_epoch = ledger_scope_states.idempotency_epoch + case when $4 then 1 else 0 end,
         report_revision = ledger_scope_states.report_revision + case when $5 then 1 else 0 end,
         updated_at = now()
       returning idempotency_epoch::text, report_revision::text, idempotency_key_required`,
      [input.tenantId, input.organizationId, input.idempotencyKeyRequired ?? null, Boolean(input.bumpEpoch), Boolean(input.bumpReportRevision)],
    );
    const row = result.rows[0];
    return { idempotencyEpoch: row.idempotency_epoch, reportRevision: row.report_revision, idempotencyKeyRequired: row.idempotency_key_required };
  });
}

export async function seedJournalEntryActionLogInDb(input: {
  tenantId: string;
  organizationId: string;
  journalEntryId: string;
  sequenceNumber: number;
  actorUserId?: string | null;
}): Promise<string> {
  const id = randomUUID();
  await withClient((client) => client.query(
    `insert into action_logs
       (id, tenant_id, organization_id, actor_user_id, command_id, action_label, resource_kind, resource_id,
        execution_state, command_payload, created_at, updated_at)
     values ($1, $2, $3, $4, 'ledger.postJournalEntry', 'Post journal entry', 'ledger.journal_entry', $5,
        'done', $6::jsonb, now(), now())`,
    [id, input.tenantId, input.organizationId, input.actorUserId ?? null, input.journalEntryId,
      JSON.stringify({ sequenceNumber: input.sequenceNumber })],
  ));
  return id;
}
