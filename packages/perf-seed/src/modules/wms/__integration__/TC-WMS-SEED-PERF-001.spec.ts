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
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes';
import { inspectTenantEncryptionSecret } from '@open-mercato/shared/lib/encryption/keyPolicy';

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'sales', 'customers'],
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

const { NODE_V8_COVERAGE: _ignoredCoverage, ...baseCliEnv } = process.env;
const cliEnv: NodeJS.ProcessEnv = {
  ...baseCliEnv,
  TENANT_DATA_ENCRYPTION: 'yes',
  ALLOW_DERIVED_KMS_FALLBACK: 'true',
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

function runMercatoResult(args: string[]) {
  return spawnSync(process.execPath, nodeArgs(args), {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 60_000,
    env: cliEnv,
  });
}

function unwrapJsonbString(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value;
    }
    return value;
  }
  return '';
}

test.describe('TC-WMS-SEED-PERF-001: mercato wms seed-perf', () => {
  test('seeds standalone WMS fixtures under text+jsonb+serial encryption, resumes cleanly, verifies balances, and serves WMS read APIs', async ({
    request,
  }) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const { tenantId } = getTokenScope(token);
    expect(tenantId, 'admin token must carry a tenantId').toBeTruthy();

    const suffix = randomUUID();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tc-wms-seed-perf-standalone-'));
    const outDir = path.join(tmpDir, 'output');
    const anchor = new Date().toISOString().slice(0, 10);
    let organizationId: string | null = null;

    try {
      organizationId = await createOrganizationFixture(request, token, {
        name: `TC-WMS-SEED-PERF-001 ${suffix}`,
        tenantId,
      });

      // Explicitly seed scoped encryption_maps covering both text (wms:warehouse.name)
      // and jsonb (wms:inventory_reservation.metadata) since wms ships no default encryption.ts.
      await withClient(async (client) => {
        await client.query(
          `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
           values ($1, 'wms:warehouse', $2, $3, $4::jsonb, true, now(), now()),
                  ($5, 'wms:inventory_reservation', $2, $3, $6::jsonb, true, now(), now()),
                  ($7, 'wms:inventory_balance', $2, $3, $8::jsonb, true, now(), now()),
                  ($9, 'wms:inventory_movement', $2, $3, $10::jsonb, true, now(), now())`,
          [
            randomUUID(),
            tenantId,
            organizationId,
            JSON.stringify([{ field: 'name' }]),
            randomUUID(),
            JSON.stringify([{ field: 'metadata' }]),
            randomUUID(),
            JSON.stringify([{ field: 'serialNumber' }]),
            randomUUID(),
            JSON.stringify([{ field: 'serialNumber' }]),
          ],
        );
      });

      const baseArgs = [
        'wms',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        organizationId,
        '--tier',
        'XS',
        '--scale',
        '0.1',
        '--batch',
        '15',
        '--anchor',
        anchor,
        '--out-dir',
        outDir,
      ];

      const firstOutput = runMercato(baseArgs);
      expect(firstOutput).toContain('verification passed');
      expect(firstOutput).toContain('yarn mercato search reindex');
      expect(firstOutput).toContain('yarn mercato query_index reindex');

      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
        suite: string;
        tenantId: string;
        organizationId: string;
        counts: Record<string, number>;
      };
      expect(manifest.suite).toBe('wms');
      expect(manifest.tenantId).toBe(tenantId);
      expect(manifest.organizationId).toBe(organizationId);
      expect(manifest.counts.wms_warehouses).toBeGreaterThanOrEqual(1);
      expect(manifest.counts.wms_inventory_lots).toBe(30);
      expect(manifest.counts.wms_putaway_tasks).toBe(15);
      expect(manifest.counts.wms_inventory_balances).toBeGreaterThan(0);
      expect(manifest.counts.wms_inventory_movements).toBeGreaterThan(0);

      const catalog = JSON.parse(await readFile(path.join(outDir, 'catalog.json'), 'utf8')) as {
        suite: string;
        warehouses: { primaryId: string | null };
        searchTerms: { unique: unknown[]; prefix: string[]; common: string[]; noMatch: string[] };
      };
      expect(catalog.suite).toBe('wms');
      expect(catalog.warehouses.primaryId).toBeTruthy();
      expect(catalog.searchTerms.unique.length).toBeGreaterThan(0);

      // Verify raw DB encryption on both text & jsonb columns, quantity_available generated column, and UoM dictionary
      const dbSnapshot = await withClient(async (client) => {
        const wh = await client.query<{ id: string; name: string }>(
          'select id, name from wms_warehouses where tenant_id = $1 and organization_id = $2 and deleted_at is null order by id',
          [tenantId, organizationId],
        );
        const res = await client.query<{ id: string; metadata: unknown }>(
          'select id, metadata from wms_inventory_reservations where tenant_id = $1 and organization_id = $2 and deleted_at is null order by id limit 5',
          [tenantId, organizationId],
        );
        const serialBalances = await client.query<{ serial_number: string }>(
          'select serial_number from wms_inventory_balances where tenant_id = $1 and organization_id = $2 and deleted_at is null and serial_number is not null limit 10',
          [tenantId, organizationId],
        );
        const serialMovements = await client.query<{ serial_number: string }>(
          'select serial_number from wms_inventory_movements where tenant_id = $1 and organization_id = $2 and deleted_at is null and serial_number is not null limit 10',
          [tenantId, organizationId],
        );
        const badAvailable = await client.query<{ total: string }>(
          `select count(*) as total from wms_inventory_balances
           where tenant_id = $1 and organization_id = $2 and deleted_at is null
             and (quantity_available < 0 or quantity_available <> quantity_on_hand - quantity_reserved - quantity_allocated)`,
          [tenantId, organizationId],
        );
        const balCount = await client.query<{ total: string }>(
          'select count(*) as total from wms_inventory_balances where tenant_id = $1 and organization_id = $2 and deleted_at is null',
          [tenantId, organizationId],
        );
        const uomEntries = await client.query<{ normalized_value: string }>(
          `select de.normalized_value
           from dictionary_entries de
           join dictionaries d on d.id = de.dictionary_id
           where d.tenant_id = $1 and d.organization_id = $2 and d.deleted_at is null
             and d.key in ('unit', 'units', 'measurement_units')`,
          [tenantId, organizationId],
        );
        return {
          warehouses: wh.rows,
          reservations: res.rows,
          serialBalances: serialBalances.rows,
          serialMovements: serialMovements.rows,
          badAvailableCount: Number(badAvailable.rows[0]?.total ?? 0),
          balanceCount: Number(balCount.rows[0]?.total ?? 0),
          uomValues: new Set(uomEntries.rows.map((r) => r.normalized_value)),
        };
      });

      expect(dbSnapshot.warehouses.length).toBe(manifest.counts.wms_warehouses);
      expect(dbSnapshot.warehouses.every((row) => isEncryptedPayloadShape(row.name))).toBe(true);
      expect(dbSnapshot.reservations.length).toBeGreaterThan(0);
      expect(
        dbSnapshot.reservations.every((row) => isEncryptedPayloadShape(unwrapJsonbString(row.metadata))),
      ).toBe(true);
      expect(dbSnapshot.serialBalances.length).toBeGreaterThan(0);
      expect(dbSnapshot.serialMovements.length).toBeGreaterThan(0);
      expect(dbSnapshot.serialBalances.every((row) => isEncryptedPayloadShape(row.serial_number))).toBe(true);
      expect(dbSnapshot.serialMovements.every((row) => isEncryptedPayloadShape(row.serial_number))).toBe(true);
      expect(dbSnapshot.badAvailableCount).toBe(0);
      expect(dbSnapshot.balanceCount).toBe(manifest.counts.wms_inventory_balances);
      for (const code of ['pc', 'kg', 'l', 'm', 'm2', 'm3', 'box', 'pallet']) {
        expect(dbSnapshot.uomValues.has(code)).toBe(true);
      }

      // --resume must add zero rows and remain green
      const resumeOutput = runMercato([...baseArgs, '--resume']);
      expect(resumeOutput).toContain('resuming from checkpoint');
      expect(resumeOutput).toContain('verification passed');
      const afterResumeCount = await withClient(async (client) => {
        const bal = await client.query<{ total: string }>(
          'select count(*) as total from wms_inventory_balances where tenant_id = $1 and organization_id = $2 and deleted_at is null',
          [tenantId, organizationId],
        );
        return Number(bal.rows[0]?.total ?? 0);
      });
      expect(afterResumeCount).toBe(dbSnapshot.balanceCount);

      // verify-balances CLI must report no balance drift detected
      const verifyOutput = runMercato([
        'wms',
        'verify-balances',
        '--tenant',
        tenantId,
        '--org',
        organizationId,
      ]);
      expect(verifyOutput).toContain('No balance drift detected');

      // Existing WMS read APIs return seeded rows & operational KPIs cleanly
      const [whResp, balResp, asnResp, putawayResp, dashResp] = await Promise.all([
        apiRequestWithSelectedOrg(request, 'GET', '/api/wms/warehouses?pageSize=20', {
          token,
          selectedOrgId: organizationId,
        }),
        apiRequestWithSelectedOrg(request, 'GET', '/api/wms/inventory/balances?pageSize=20', {
          token,
          selectedOrgId: organizationId,
        }),
        apiRequestWithSelectedOrg(request, 'GET', '/api/wms/asns?pageSize=20', {
          token,
          selectedOrgId: organizationId,
        }),
        apiRequestWithSelectedOrg(request, 'GET', '/api/wms/putaway-tasks?pageSize=20', {
          token,
          selectedOrgId: organizationId,
        }),
        apiRequestWithSelectedOrg(request, 'GET', '/api/wms/dashboard/operational', {
          token,
          selectedOrgId: organizationId,
        }),
      ]);

      expect(whResp.status()).toBe(200);
      expect(balResp.status()).toBe(200);
      expect(asnResp.status()).toBe(200);
      expect(putawayResp.status()).toBe(200);
      expect(dashResp.status()).toBe(200);

      const whBody = await readJsonSafe<{ items?: unknown[] }>(whResp);
      const balBody = await readJsonSafe<{ items?: unknown[] }>(balResp);
      const asnBody = await readJsonSafe<{ items?: unknown[] }>(asnResp);
      const putawayBody = await readJsonSafe<{ items?: unknown[] }>(putawayResp);
      const dashBody = await readJsonSafe<{ kpis?: Array<{ id: string; count: number }> }>(dashResp);

      expect(whBody?.items?.length).toBeGreaterThan(0);
      expect(balBody?.items?.length).toBeGreaterThan(0);
      expect(asnBody?.items?.length).toBeGreaterThan(0);
      expect(putawayBody?.items?.length).toBeGreaterThan(0);
      expect(dashBody?.kpis?.length).toBeGreaterThan(0);
    } finally {
      try {
        if (organizationId) {
          await deleteOrganizationIfExists(request, token, organizationId);
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test('links real Catalog/Sales/Customers records with --link-existing and refuses empty pools, pool drift, and secondary collisions', async ({
    request,
  }) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const { tenantId } = getTokenScope(token);
    expect(tenantId).toBeTruthy();

    const suffix = randomUUID();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tc-wms-seed-perf-linked-'));
    const outDir = path.join(tmpDir, 'out-linked');
    const outDirCollision = path.join(tmpDir, 'out-collision');
    let organizationId: string | null = null;
    let collisionOrgId: string | null = null;

    try {
      organizationId = await createOrganizationFixture(request, token, {
        name: `TC-WMS-SEED-PERF-001-linked ${suffix}`,
        tenantId,
      });

      // Empty pool refusal -> exit code 2
      const emptyPoolRun = runMercatoResult([
        'wms',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        organizationId,
        '--tier',
        'XS',
        '--scale',
        '0.05',
        '--link-existing',
        '--out-dir',
        outDir,
      ]);
      expect(emptyPoolRun.status).toBe(2);
      expect(emptyPoolRun.stderr).toContain('No active catalog_product_variants found');

      // Seed real scoped catalog products/variants, sales orders, and customer entities
      const productId = randomUUID();
      const variantId1 = randomUUID();
      const variantId2 = randomUUID();
      const orderId1 = randomUUID();
      const orderId2 = randomUUID();
      const customerId = randomUUID();

      await withClient(async (client) => {
        await client.query(
          `insert into catalog_products (id, organization_id, tenant_id, title, is_active, created_at, updated_at)
           values ($1, $2, $3, $4, true, now(), now())`,
          [productId, organizationId, tenantId, `Linked Product ${suffix}`],
        );
        await client.query(
          `insert into catalog_product_variants (id, product_id, organization_id, tenant_id, name, sku, is_default, is_active, created_at, updated_at)
           values ($1, $2, $3, $4, 'Var 1', $5, true, true, now(), now()),
                  ($6, $2, $3, $4, 'Var 2', null, false, true, now(), now())`,
          [variantId1, productId, organizationId, tenantId, `LNK-${suffix.slice(0, 8)}-1`, variantId2],
        );
        await client.query(
          `insert into sales_orders (id, organization_id, tenant_id, order_number, status, currency_code, created_at, updated_at)
           values ($1, $2, $3, $4, 'confirmed', 'USD', now(), now()),
                  ($5, $2, $3, $6, 'fulfilled', 'USD', now(), now())`,
          [orderId1, organizationId, tenantId, `SO-LNK-${suffix.slice(0, 8)}-1`, orderId2, `SO-LNK-${suffix.slice(0, 8)}-2`],
        );
        await client.query(
          `insert into customer_entities (id, organization_id, tenant_id, kind, display_name, is_active, created_at, updated_at)
           values ($1, $2, $3, 'company', $4, true, now(), now())`,
          [customerId, organizationId, tenantId, `Linked Vendor ${suffix}`],
        );
      });

      const catalogCatPath = path.join(tmpDir, 'catalog.json');
      const salesCatPath = path.join(tmpDir, 'sales.json');
      const customersCatPath = path.join(tmpDir, 'customers.json');

      await writeFile(
        catalogCatPath,
        JSON.stringify({
          version: 1,
          suite: 'catalog',
          tenantId,
          organizationId,
          variants: { ids: [variantId1, variantId2], byProduct: { [productId]: [variantId1, variantId2] } },
        }),
      );
      await writeFile(
        salesCatPath,
        JSON.stringify({
          version: 1,
          suite: 'sales',
          tenantId,
          organizationId,
          orders: { light: [orderId1, orderId2], numbers: ['SO-LNK-IGNORE'] },
        }),
      );
      // Customers catalog intentionally omits `suite`
      await writeFile(
        customersCatPath,
        JSON.stringify({
          version: 1,
          tenantId,
          organizationId,
          companies: { light: [customerId] },
        }),
      );

      const linkedArgs = [
        'wms',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        organizationId,
        '--tier',
        'XS',
        '--scale',
        '0.05',
        '--anchor',
        '2026-12-23',
        '--link-existing',
        '--catalog-catalog',
        catalogCatPath,
        '--sales-catalog',
        salesCatPath,
        '--customers-catalog',
        customersCatPath,
        '--out-dir',
        outDir,
      ];

      const linkedOut = runMercato(linkedArgs);
      expect(linkedOut).toContain('verification passed');

      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
        linkedReferences?: Record<string, { source: string; count: number; catalogPath?: string }>;
      };
      expect(manifest.linkedReferences?.catalog_variants).toMatchObject({ source: 'database', count: 2 });
      expect(manifest.linkedReferences?.sales_orders).toMatchObject({ source: 'database', count: 2 });
      expect(manifest.linkedReferences?.customer_entities).toMatchObject({ source: 'database', count: 1 });
      expect(manifest.linkedReferences?.catalog_variants?.catalogPath).toBeUndefined();

      // Pool drift refusal on --resume after modifying scoped DB pool -> exit 2
      const orderId3 = randomUUID();
      await withClient(async (client) => {
        await client.query(
          `insert into sales_orders (id, organization_id, tenant_id, order_number, status, currency_code, created_at, updated_at)
           values ($1, $2, $3, $4, 'confirmed', 'USD', now(), now())`,
          [orderId3, organizationId, tenantId, `SO-LNK-${suffix.slice(0, 8)}-3`],
        );
      });
      await writeFile(
        salesCatPath,
        JSON.stringify({
          version: 1,
          suite: 'sales',
          tenantId,
          organizationId,
          orders: { light: [orderId1, orderId2, orderId3] },
        }),
      );
      const driftRun = runMercatoResult([...linkedArgs, '--resume']);
      expect(driftRun.status).toBe(2);
      expect(driftRun.stderr).toContain('Checkpoint inputs changed');

      // Secondary-index collision refusal in a separate org containing ONLY a colliding
      // wms_product_inventory_profiles row (no WH-PERF-001) so checkLinkedSecondaryCollisions is exercised directly.
      collisionOrgId = await createOrganizationFixture(request, token, {
        name: `TC-WMS-SEED-PERF-001-collision ${suffix}`,
        tenantId,
      });
      const colProductId = randomUUID();
      const colVariantId = randomUUID();
      const colOrderId = randomUUID();
      await withClient(async (client) => {
        await client.query(
          `insert into catalog_products (id, organization_id, tenant_id, title, is_active, created_at, updated_at)
           values ($1, $2, $3, $4, true, now(), now())`,
          [colProductId, collisionOrgId, tenantId, `Collision Product ${suffix}`],
        );
        await client.query(
          `insert into catalog_product_variants (id, product_id, organization_id, tenant_id, name, sku, is_default, is_active, created_at, updated_at)
           values ($1, $2, $3, $4, 'Var 1', $5, true, true, now(), now())`,
          [colVariantId, colProductId, collisionOrgId, tenantId, `COL-${suffix.slice(0, 8)}`],
        );
        await client.query(
          `insert into sales_orders (id, organization_id, tenant_id, order_number, status, currency_code, created_at, updated_at)
           values ($1, $2, $3, $4, 'confirmed', 'USD', now(), now())`,
          [colOrderId, collisionOrgId, tenantId, `SO-COL-${suffix.slice(0, 8)}`],
        );
        await client.query(
          `insert into wms_product_inventory_profiles (id, organization_id, tenant_id, catalog_product_id, catalog_variant_id, default_uom, track_lot, track_serial, track_expiration, default_strategy, reorder_point, safety_stock, created_at, updated_at)
           values ($1, $2, $3, $4, null, 'pc', false, false, false, 'fifo', 0, 0, now(), now())`,
          [randomUUID(), collisionOrgId, tenantId, colProductId],
        );
      });
      const collisionRun = runMercatoResult([
        'wms',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        collisionOrgId,
        '--tier',
        'XS',
        '--scale',
        '0.05',
        '--allow-non-empty',
        '--link-existing',
        '--out-dir',
        outDirCollision,
      ]);
      expect(collisionRun.status).toBe(2);
      expect(collisionRun.stderr).toContain('wms_product_inventory_profiles');
    } finally {
      try {
        if (collisionOrgId) {
          await deleteOrganizationIfExists(request, token, collisionOrgId);
        }
        if (organizationId) {
          await deleteOrganizationIfExists(request, token, organizationId);
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }
  });
});
