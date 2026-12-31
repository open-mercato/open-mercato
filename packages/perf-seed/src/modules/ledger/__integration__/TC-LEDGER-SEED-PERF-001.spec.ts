import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures';
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes';
import { inspectTenantEncryptionSecret } from '@open-mercato/shared/lib/encryption/keyPolicy';

export const integrationMeta = {
  dependsOnModules: ['ledger', 'ledger_dimensions', 'ledger_invoices', 'currencies', 'sales'],
};

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..');
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js');
const appDir = path.join(repoRoot, 'apps', 'mercato');

const seedCli = path.join(repoRoot, 'packages', 'perf-seed', 'src', 'cli.ts')

function nodeArgs(args: string[]): string[] {
  const [suite, command, ...rest] = args
  return command === 'seed-perf' ? [seedCli, suite, ...rest] : [cliBin, ...args]
}

const ENCRYPTION_ENV = {
  TENANT_DATA_ENCRYPTION: 'yes',
  ALLOW_DERIVED_KMS_FALLBACK: 'true',
};

const { NODE_V8_COVERAGE: _ignoredCoverage, ...baseCliEnv } = process.env;
const cliEnv: NodeJS.ProcessEnv = {
  ...baseCliEnv,
  ...ENCRYPTION_ENV,
  FORCE_COLOR: '0',
  NODE_NO_WARNINGS: '1',
};
const effectiveCliEnv = { ...cliEnv };
loadEnv({ path: path.join(appDir, '.env'), processEnv: effectiveCliEnv, quiet: true });
if (inspectTenantEncryptionSecret(effectiveCliEnv) !== 'ok') {
  cliEnv.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = randomBytes(32).toString('hex');
}

function runMercato(args: string[]): string {
  return execFileSync(process.execPath, nodeArgs(args), {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 90_000,
    env: cliEnv,
  });
}

function runMercatoRaw(args: string[]) {
  return spawnSync(process.execPath, nodeArgs(args), {
    cwd: appDir,
    encoding: 'utf8',
    env: cliEnv,
    timeout: 30_000,
  });
}

function activateEncryptionMaps(tenantId: string, organizationId: string): void {
  const output = runMercato(['entities', 'seed-encryption', '--tenant', tenantId, '--org', organizationId]);
  expect(output).not.toContain('TENANT_DATA_ENCRYPTION is disabled');
  expect(output).toContain('Encryption maps seeded');
  expect(output).toContain('ledger:journal_entry_line');
}

test.describe('TC-LEDGER-SEED-PERF-001: mercato ledger seed-perf CLI & DB invariants', () => {
  test('validates tenant ownership, seals contractor_snapshot ciphertext, balances trial balance, and resumes idempotently', async ({
    request,
  }) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const { tenantId, userId } = getTokenScope(token);
    expect(tenantId).toBeTruthy();
    expect(userId).toBeTruthy();

    const suffix = randomUUID();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-ledger-seed-perf-'));
    const output = path.join(directory, 'output');
    const ownersFile = path.join(directory, 'owners.json');
    const foreignTenantId = randomUUID();
    const foreignUserId = randomUUID();
    let organizationId: string | null = null;

    try {
      organizationId = await createOrganizationFixture(request, token, {
        name: `Ledger perf seed ${suffix}`,
        tenantId,
      });

      const baseArgs = [
        'ledger', 'seed-perf',
        '--tier', 'XS',
        '--scale', '0.1',
        '--batch', '5',
        '--anchor', '2026-11-26',
        '--owners-file', ownersFile,
        '--out-dir', output,
      ];

      await withClient(async (client) => {
        await client.query(
          'insert into tenants (id, name, created_at, updated_at) values ($1, $2, now(), now())',
          [foreignTenantId, `Ledger perf control ${suffix}`],
        );
        await client.query(
          'insert into users (id, tenant_id, email, created_at) values ($1, $2, $3, now())',
          [foreignUserId, foreignTenantId, `ledger-perf-${suffix}@example.test`],
        );
      });

      // Cross-tenant owner refusal before any write
      await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: foreignUserId }] }));
      const rejectedOwner = runMercatoRaw([...baseArgs, '--tenant', tenantId, '--org', organizationId]);
      expect(rejectedOwner.status).toBe(2);
      expect(rejectedOwner.stderr).toContain('Every owner must be an existing user of the selected tenant');

      // Cross-tenant org refusal
      const rejectedScope = runMercatoRaw([...baseArgs, '--tenant', foreignTenantId, '--org', organizationId]);
      expect(rejectedScope.status).not.toBe(0);
      expect(rejectedScope.stderr).toMatch(/organization must.*belong|Database CLI tenant binding is unavailable/i);

      const countEntries = () =>
        withClient(async (client) => {
          const res = await client.query<{ total: string }>(
            'select count(*)::text as total from journal_entries where tenant_id = $1 and organization_id = $2',
            [tenantId, organizationId],
          );
          return Number(res.rows[0]?.total ?? 0);
        });
      expect(await countEntries()).toBe(0);

      // Valid standalone run with encryption active
      await writeFile(ownersFile, JSON.stringify({ owners: [{ userId }] }));
      activateEncryptionMaps(tenantId, organizationId);

      const validArgs = [...baseArgs, '--tenant', tenantId, '--org', organizationId];
      const firstRunOutput = runMercato(validArgs);
      expect(firstRunOutput).toContain('verification passed');
      expect(await countEntries()).toBe(20);

      // Verify strict double-entry balance parity and ciphertext at rest in Postgres
      await withClient(async (client) => {
        const totals = await client.query<{ total_debit: string; total_credit: string }>(
          'select coalesce(sum(debit), 0)::text as total_debit, coalesce(sum(credit), 0)::text as total_credit from journal_entry_lines where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );
        expect(totals.rows[0]?.total_debit).toBe(totals.rows[0]?.total_credit);
        expect(Number(totals.rows[0]?.total_debit)).toBeGreaterThan(0);

        const unbalanced = await client.query<{ id: string }>(
          'select journal_entry_id as id from journal_entry_lines where tenant_id = $1 and organization_id = $2 group by journal_entry_id having sum(debit) <> sum(credit)',
          [tenantId, organizationId],
        );
        expect(unbalanced.rows).toEqual([]);

        const snapshots = await client.query<{ contractor_snapshot: unknown }>(
          'select contractor_snapshot from journal_entry_lines where tenant_id = $1 and organization_id = $2 and contractor_snapshot is not null',
          [tenantId, organizationId],
        );
        expect(snapshots.rows.length).toBeGreaterThan(0);
        for (const row of snapshots.rows) {
          const raw = typeof row.contractor_snapshot === 'string'
            ? row.contractor_snapshot
            : JSON.stringify(row.contractor_snapshot);
          expect(isEncryptedPayloadShape(raw)).toBe(true);
        }
      });

      const manifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8')) as {
        tenantId: string;
        organizationId: string;
        counts: { journalEntries: number; fiscalPeriods: number };
      };
      expect(manifest).toMatchObject({
        tenantId,
        organizationId,
        counts: { journalEntries: 20, fiscalPeriods: 24 },
      });

      // Resume is idempotent and does not add duplicate rows
      const resumeOutput = runMercato([...validArgs, '--resume']);
      expect(resumeOutput).toContain('resuming at entries=20/20');
      expect(resumeOutput).toContain('verification passed');
      expect(await countEntries()).toBe(20);
    } finally {
      try {
        if (organizationId) {
          await deleteOrganizationIfExists(request, token, organizationId);
        }
        await withClient(async (client) => {
          await client.query('delete from users where id = $1 and tenant_id = $2', [foreignUserId, foreignTenantId]);
          await client.query('delete from tenants where id = $1', [foreignTenantId]);
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  test('fails closed on --link-existing when sales tables are empty and links real sales_invoices/sales_orders when present', async ({
    request,
  }) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const { tenantId } = getTokenScope(token);
    expect(tenantId).toBeTruthy();

    const suffix = randomUUID();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-ledger-seed-link-'));
    const output = path.join(directory, 'output');
    let organizationId: string | null = null;
    const orderId = randomUUID();
    const invoiceId = randomUUID();
    const invoiceLineId = randomUUID();

    try {
      organizationId = await createOrganizationFixture(request, token, {
        name: `Ledger link seed ${suffix}`,
        tenantId,
      });
      activateEncryptionMaps(tenantId, organizationId);

      const linkArgs = [
        'ledger', 'seed-perf',
        '--tenant', tenantId,
        '--org', organizationId,
        '--tier', 'XS',
        '--scale', '0.05',
        '--anchor', '2026-11-26',
        '--link-existing',
        '--out-dir', output,
      ];

      // Fail closed when upstream sales_invoices/sales_orders do not exist in scope
      const missingUpstream = runMercatoRaw(linkArgs);
      expect(missingUpstream.status).toBe(2);
      expect(missingUpstream.stderr).toContain('sales_invoices');

      // Insert real scoped sales_order + sales_invoice + sales_invoice_line
      await withClient(async (client) => {
        await client.query(
          `insert into sales_orders
            (id, organization_id, tenant_id, order_number, currency_code, placed_at, created_at, updated_at)
           values ($1, $2, $3, $4, 'PLN', now(), now(), now())`,
          [orderId, organizationId, tenantId, `SO-LEDGER-${suffix.slice(0, 8)}`],
        );
        await client.query(
          `insert into sales_invoices
            (id, order_id, organization_id, tenant_id, invoice_number, currency_code,
             subtotal_net_amount, subtotal_gross_amount, discount_total_amount, tax_total_amount,
             grand_total_net_amount, grand_total_gross_amount, paid_total_amount, outstanding_amount,
             issue_date, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 'PLN',
             '1000.0000', '1230.0000', '0.0000', '230.0000',
             '1000.0000', '1230.0000', '0.0000', '1230.0000',
             '2026-08-15', now(), now())`,
          [invoiceId, orderId, organizationId, tenantId, `INV-LEDGER-${suffix.slice(0, 8)}`],
        );
        await client.query(
          `insert into sales_invoice_lines
            (id, invoice_id, organization_id, tenant_id, line_number, kind, currency_code,
             quantity, normalized_quantity, unit_price_net, unit_price_gross,
             discount_amount, discount_percent, tax_rate, tax_amount,
             total_net_amount, total_gross_amount)
           values ($1, $2, $3, $4, 1, 'product', 'PLN',
             '1.0000', '1.000000', '1000.0000', '1230.0000',
             '0.0000', '0.0000', '0.2300', '230.0000',
             '1000.0000', '1230.0000')`,
          [invoiceLineId, invoiceId, organizationId, tenantId],
        );
      });

      const linkedOutput = runMercato(linkArgs);
      expect(linkedOutput).toContain('verification passed');

      await withClient(async (client) => {
        const postings = await client.query<{ sales_invoice_id: string }>(
          'select sales_invoice_id::text as sales_invoice_id from sales_invoice_gl_postings where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );
        expect(postings.rows.map((r) => r.sales_invoice_id)).toEqual([invoiceId]);

        const lineAccounts = await client.query<{ sales_invoice_line_id: string }>(
          'select sales_invoice_line_id::text as sales_invoice_line_id from sales_invoice_line_revenue_accounts where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );
        expect(lineAccounts.rows.map((r) => r.sales_invoice_line_id)).toEqual([invoiceLineId]);
      });

      const manifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8')) as {
        linkedReferences?: Record<string, { count: number; fingerprint: string }>;
      };
      expect(manifest.linkedReferences?.sales_invoices?.count).toBe(1);
      expect(manifest.linkedReferences?.sales_orders?.count).toBe(1);
    } finally {
      try {
        if (organizationId) {
          await deleteOrganizationIfExists(request, token, organizationId);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});
