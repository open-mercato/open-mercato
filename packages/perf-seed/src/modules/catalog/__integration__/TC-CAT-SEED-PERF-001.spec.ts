import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import {
  createOrganizationInDb,
  deleteOrganizationInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures';
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes';
import { inspectTenantEncryptionSecret } from '@open-mercato/shared/lib/encryption/keyPolicy';

/**
 * TC-CAT-SEED-PERF-001: End-to-end PostgreSQL integration coverage for
 * `mercato catalog seed-perf` after migrating onto `@open-mercato/shared/lib/perfSeed`
 * (`perf-v2` profile and checkpoint format v2).
 *
 * Covers the real CLI + PostgreSQL + KMS boundary without relying on seeded/demo data:
 * 1. Wrong tenant/org scope refusal (zero rows, no checkpoint).
 * 2. Retired `perf-v1` profile and legacy flat v1 checkpoint + partial base rows refusal.
 * 3. Encrypted text (`catalog_products.description`) and encrypted JSONB
 *    (`catalog_products.dimensions`, `catalog_product_variants.option_values`) round-trip
 *    with ciphertext verified at rest via raw SQL and decrypted reads via `verifySeed`.
 * 4. Interrupted mid-run batch replay + `--resume` without `--anchor` (reusing saved anchor
 *    and replaying already-inserted rows idempotently without duplicates).
 * 5. PostgreSQL session advisory lock contention (`withPerfSeedLock` -> exit 4).
 * 6. Soft-deleted / different-seed `SKU-000001` collision guard on fresh runs (-> exit 2,
 *    no checkpoint written).
 */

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

function runMercatoResult(args: string[]) {
  return spawnSync(process.execPath, nodeArgs(args), {
    cwd: appDir,
    encoding: 'utf8',
    env: cliEnv,
    timeout: 90_000,
  });
}

const TENANT_CLEANUP_TABLES = [
  'catalog_product_variant_prices',
  'catalog_product_unit_conversions',
  'catalog_product_tag_assignments',
  'catalog_product_category_assignments',
  'catalog_product_offers',
  'catalog_product_variants',
  'catalog_products',
  'catalog_services',
  'catalog_product_categories',
  'catalog_product_tags',
  'catalog_product_option_schemas',
  'catalog_price_kinds',
  'dictionary_entries',
  'dictionaries',
  'encryption_maps',
] as const;

async function createDisposableTenant(name: string): Promise<string> {
  const tenantId = randomUUID();
  await withClient(async (client) => {
    await client.query(
      'insert into tenants (id, name, created_at, updated_at) values ($1, $2, now(), now())',
      [tenantId, name],
    );
  });
  return tenantId;
}

async function cleanupDisposableTenant(tenantId: string | null, organizationId: string | null): Promise<void> {
  if (tenantId) {
    await withClient(async (client) => {
      for (const table of TENANT_CLEANUP_TABLES) {
        await client.query(`delete from ${table} where tenant_id = $1`, [tenantId]);
      }
    });
  }
  await deleteOrganizationInDb(organizationId);
  if (tenantId) {
    await withClient(async (client) => {
      await client.query('delete from tenants where id = $1', [tenantId]);
    });
  }
}

test.describe('catalog seed-perf PostgreSQL boundary coverage (perf-v2)', () => {
  test('refuses wrong tenant/org scope and retired v1 profile or legacy checkpoint with partial rows', async () => {
    test.slow();
    const suffix = randomUUID();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-cat-seed-perf-guards-'));
    const wrongScopeOut = path.join(directory, 'wrong-scope');
    const legacyOut = path.join(directory, 'legacy-v1');
    let tenantId: string | null = null;
    let foreignTenantId: string | null = null;
    let organizationId: string | null = null;

    try {
      tenantId = await createDisposableTenant(`TC-CAT-SEED-PERF guards ${suffix}`);
      foreignTenantId = await createDisposableTenant(`TC-CAT-SEED-PERF foreign ${suffix}`);
      organizationId = await createOrganizationInDb({
        name: `TC-CAT-SEED-PERF guards org ${suffix}`,
        tenantId,
      });

      // 1. Wrong tenant/org scope must be refused without writing rows or state.
      const wrongScope = runMercatoResult([
        'catalog', 'seed-perf',
        '--tenant', foreignTenantId,
        '--org', organizationId,
        '--tier', 'XS',
        '--scale', '0.02',
        '--anchor', '2026-11-26',
        '--out-dir', wrongScopeOut,
      ]);
      expect(wrongScope.status).not.toBe(0);
      expect(wrongScope.stderr).toMatch(/organization must.*belong|Database CLI tenant binding is unavailable/i);
      await expect(access(path.join(wrongScopeOut, 'seed-state.json'))).rejects.toThrow();

      const countAfterWrongScope = await withClient(async (client) => {
        const res = await client.query<{ count: string }>(
          'select count(*)::text as count from catalog_products where organization_id = $1',
          [organizationId],
        );
        return Number(res.rows[0]?.count ?? 0);
      });
      expect(countAfterWrongScope).toBe(0);

      // 2. Retired --profile perf-v1 must fail with exit 2 and guidance.
      const retiredProfile = runMercatoResult([
        'catalog', 'seed-perf',
        '--tenant', tenantId,
        '--org', organizationId,
        '--tier', 'XS',
        '--profile', 'perf-v1',
        '--scale', '0.02',
        '--out-dir', legacyOut,
      ]);
      expect(retiredProfile.status).toBe(2);
      expect(retiredProfile.stderr).toMatch(/perf-v1.*retired.*perf-v2/i);

      // 3. Base-version flat v1 checkpoint alongside partially seeded rows must be refused cleanly.
      const legacyProductId = randomUUID();
      await withClient(async (client) => {
        await client.query(
          `insert into catalog_products
             (id, tenant_id, organization_id, title, sku, handle, product_type, is_configurable, is_active, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, 'simple', false, true, now(), now())`,
          [legacyProductId, tenantId, organizationId, 'Legacy v1 Partial Product', 'SKU-000001', `legacy-v1-partial-${suffix}`],
        );
      });

      await mkdir(legacyOut, { recursive: true });
      await writeFile(
        path.join(legacyOut, 'seed-state.json'),
        JSON.stringify({
          version: 1,
          identity: {
            suite: 'catalog',
            profile: 'perf-v1',
            tier: 'XS',
            seed: 42,
            anchor: '2026-11-26',
            scale: 0.02,
            tenantId,
            organizationId,
            productCount: 10,
            serviceCount: 1,
          },
          nextProductIndex: 4,
          nextServiceIndex: 0,
          counts: {
            products: 4,
            variants: 0,
            prices: 0,
            priceHistory: 0,
            categories: 0,
            categoryAssignments: 0,
            tags: 0,
            tagAssignments: 0,
            optionSchemas: 0,
            offers: 0,
            services: 0,
            unitConversions: 0,
          },
          baseline: {
            products: 0,
            variants: 0,
            prices: 0,
            priceHistory: 0,
            categories: 0,
            categoryAssignments: 0,
            tags: 0,
            tagAssignments: 0,
            optionSchemas: 0,
            offers: 0,
            services: 0,
            unitConversions: 0,
          },
          startedAt: '2026-11-26T10:00:00.000Z',
          updatedAt: '2026-11-26T10:01:00.000Z',
          insertFinishedAt: null,
        }),
      );

      const legacyResume = runMercatoResult([
        'catalog', 'seed-perf',
        '--tenant', tenantId,
        '--org', organizationId,
        '--tier', 'XS',
        '--scale', '0.02',
        '--resume',
        '--out-dir', legacyOut,
      ]);
      expect(legacyResume.status).toBe(2);
      expect(legacyResume.stderr).toMatch(/Legacy catalog seed-perf v1 checkpoint.*retired.*perf-v2/i);

      const rowsAfterLegacyResume = await withClient(async (client) => {
        const res = await client.query<{ id: string }>(
          'select id from catalog_products where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );
        return res.rows.map((row) => row.id);
      });
      expect(rowsAfterLegacyResume).toEqual([legacyProductId]);
    } finally {
      try {
        await cleanupDisposableTenant(tenantId, organizationId);
        await cleanupDisposableTenant(foreignTenantId, null);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  test('seeds encrypted JSONB, replays interrupted batches on resume, enforces advisory lock, and blocks soft-deleted SKU collisions', async () => {
    test.slow();
    const suffix = randomUUID();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-cat-seed-perf-e2e-'));
    const outDir = path.join(directory, 'seed-out');
    const collisionOutDir = path.join(directory, 'collision-out');
    let tenantId: string | null = null;
    let organizationId: string | null = null;

    try {
      tenantId = await createDisposableTenant(`TC-CAT-SEED-PERF e2e ${suffix}`);
      organizationId = await createOrganizationInDb({
        name: `TC-CAT-SEED-PERF e2e org ${suffix}`,
        tenantId,
      });

      // Configure tenant encryption maps covering text + JSONB columns on products and variants.
      await withClient(async (client) => {
        await client.query(
          `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
           values ($1, 'catalog:catalog_product', $2, $3, $4::jsonb, true, now(), now()),
                  ($5, 'catalog:catalog_product_variant', $2, $3, $6::jsonb, true, now(), now())`,
          [
            randomUUID(),
            tenantId,
            organizationId,
            JSON.stringify([{ field: 'description' }, { field: 'dimensions' }]),
            randomUUID(),
            JSON.stringify([{ field: 'option_values' }]),
          ],
        );
      });

      const baseArgs = [
        'catalog', 'seed-perf',
        '--tenant', tenantId,
        '--org', organizationId,
        '--tier', 'XS',
        '--batch', '4',
        '--seed', '42',
        '--out-dir', outDir,
      ];

      // 1. Fresh seed of the first 4 products (--scale 0.008) with encryption enabled (text + JSONB).
      const firstOutput = runMercato([...baseArgs, '--scale', '0.008', '--anchor', '2026-11-26']);
      expect(firstOutput).toContain('verification passed');

      const stateAfterSeed = JSON.parse(await readFile(path.join(outDir, 'seed-state.json'), 'utf8')) as {
        version: number;
        identity: {
          suite: string;
          profile: string;
          tier: string;
          seed: number;
          anchor: string;
          scale: number;
          tenantId: string;
          organizationId: string;
          productCount: number;
          serviceCount: number;
        };
        progress: { nextProductIndex: number; nextServiceIndex: number };
        counts: Record<string, number>;
        baseline: Record<string, number>;
        inputsChecksum: string;
        startedAt: string;
        updatedAt: string;
        insertFinishedAt: string | null;
      };
      expect(stateAfterSeed.version).toBe(2);
      expect(stateAfterSeed.identity.profile).toBe('perf-v2');
      expect(stateAfterSeed.identity.anchor).toBe('2026-11-26');
      expect(stateAfterSeed.progress).toEqual({ nextProductIndex: 4, nextServiceIndex: 1 });
      expect(stateAfterSeed.insertFinishedAt).not.toBeNull();

      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
        profile: string;
        counts: Record<string, number>;
      };
      const catalog = JSON.parse(await readFile(path.join(outDir, 'catalog.json'), 'utf8')) as {
        profile: string;
      };
      expect(manifest.profile).toBe('perf-v2');
      expect(manifest.counts.products).toBe(4);
      expect(manifest.counts.services).toBe(1);
      expect(catalog.profile).toBe('perf-v2');

      // Assert ciphertext at rest for text (description) and JSONB (dimensions, option_values).
      const encryptedProbe = await withClient(async (client) => {
        const products = await client.query<{ id: string; sku: string; description: string | null; dimensions: unknown }>(
          'select id, sku, description, dimensions from catalog_products where tenant_id = $1 and organization_id = $2 order by sku',
          [tenantId, organizationId],
        );
        const variants = await client.query<{ id: string; option_values: unknown }>(
          'select id, option_values from catalog_product_variants where tenant_id = $1 and organization_id = $2 and option_values is not null',
          [tenantId, organizationId],
        );
        return { products: products.rows, variants: variants.rows };
      });
      expect(encryptedProbe.products).toHaveLength(4);
      expect(
        encryptedProbe.products.every((row) => typeof row.description === 'string' && isEncryptedPayloadShape(row.description)),
      ).toBe(true);
      const nonNullDimensions = encryptedProbe.products.filter((row) => row.dimensions !== null);
      expect(nonNullDimensions.length).toBeGreaterThan(0);
      expect(
        nonNullDimensions.every((row) => typeof row.dimensions === 'string' && isEncryptedPayloadShape(row.dimensions)),
      ).toBe(true);
      expect(encryptedProbe.variants.length).toBeGreaterThan(0);
      expect(
        encryptedProbe.variants.every((row) => typeof row.option_values === 'string' && isEncryptedPayloadShape(row.option_values)),
      ).toBe(true);

      // 2. Interrupted batch replay + --resume without --anchor:
      // Products 0..3 (plus their immutable Omnibus price history) are already in PostgreSQL.
      // Delete the single service row and write a mid-run 10-product (--scale 0.02) checkpoint at
      // nextProductIndex=2 so --resume replays indices 2..3 idempotently (on conflict do nothing),
      // inserts indices 4..9 and service 0, and reuses the saved anchor 2026-11-26.
      const partialCounts = await withClient(async (client) => {
        await client.query(
          'delete from catalog_services where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );

        const keptPrefixIds = encryptedProbe.products.slice(0, 2).map((row) => row.id);
        const countFor = async (table: string, filterByProduct = true) => {
          const res = await client.query<{ count: string }>(
            filterByProduct
              ? `select count(*)::text as count from ${table} where tenant_id = $1 and organization_id = $2 and product_id = any($3::uuid[])`
              : `select count(*)::text as count from ${table} where tenant_id = $1 and organization_id = $2 and id = any($3::uuid[])`,
            [tenantId, organizationId, keptPrefixIds],
          );
          return Number(res.rows[0]?.count ?? 0);
        };
        return {
          ...stateAfterSeed.counts,
          products: await countFor('catalog_products', false),
          variants: await countFor('catalog_product_variants'),
          prices: await countFor('catalog_product_variant_prices'),
          priceHistory: await countFor('catalog_price_history_entries'),
          categoryAssignments: await countFor('catalog_product_category_assignments'),
          tagAssignments: await countFor('catalog_product_tag_assignments'),
          offers: await countFor('catalog_product_offers'),
          unitConversions: await countFor('catalog_product_unit_conversions'),
          services: 0,
        };
      });

      await writeFile(
        path.join(outDir, 'seed-state.json'),
        JSON.stringify(
          {
            ...stateAfterSeed,
            identity: {
              ...stateAfterSeed.identity,
              scale: 0.02,
              productCount: 10,
              serviceCount: 1,
            },
            progress: { nextProductIndex: 2, nextServiceIndex: 0 },
            counts: partialCounts,
            insertFinishedAt: null,
          },
          null,
          2,
        ),
      );

      const resumeArgs = [...baseArgs, '--scale', '0.02', '--resume'];

      // 3. Advisory lock contention must exit 4 immediately without mutating rows.
      const scopeLockKey = `catalog.seed-perf:scope:${tenantId}:${organizationId}`;
      const lockedRun = await withClient(async (client) => {
        const lockRes = await client.query<{ locked: boolean }>(
          'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
          [scopeLockKey],
        );
        expect(lockRes.rows[0]?.locked).toBe(true);
        try {
          return runMercatoResult(resumeArgs);
        } finally {
          await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [scopeLockKey]);
        }
      });
      expect(lockedRun.status).toBe(4);
      expect(lockedRun.stderr).toContain('already active');

      // 4. Resume after lock release (omitting --anchor to prove saved anchor reuse + batch replay).
      const resumedOutput = runMercato(resumeArgs);
      expect(resumedOutput).toContain('anchor=2026-11-26');
      expect(resumedOutput).toContain('resuming at product 2/10, service 0/1');
      expect(resumedOutput).toContain('verification passed');

      const postResumeCount = await withClient(async (client) => {
        const res = await client.query<{ count: string }>(
          'select count(*)::text as count from catalog_products where tenant_id = $1 and organization_id = $2 and deleted_at is null',
          [tenantId, organizationId],
        );
        return Number(res.rows[0]?.count ?? 0);
      });
      expect(postResumeCount).toBe(10);

      // 5. Soft-deleted / different-seed collision guard on a fresh run.
      await withClient(async (client) => {
        await client.query(
          'update catalog_products set deleted_at = now() where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );
      });

      const collision = runMercatoResult([
        'catalog', 'seed-perf',
        '--tenant', tenantId,
        '--org', organizationId,
        '--tier', 'XS',
        '--scale', '0.02',
        '--seed', '99',
        '--anchor', '2026-11-26',
        '--out-dir', collisionOutDir,
      ]);
      expect(collision.status).toBe(2);
      expect(collision.stderr).toContain('SKU-000001');
      await expect(access(path.join(collisionOutDir, 'seed-state.json'))).rejects.toThrow();
    } finally {
      try {
        await cleanupDisposableTenant(tenantId, organizationId);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});
