import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { inspectTenantEncryptionSecret } from '@open-mercato/shared/lib/encryption/keyPolicy';
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes';

/**
 * TC-CUSTOMERS-SEED-001: `mercato customers seed-examples` stays idempotent when tenant
 * data encryption is active.
 *
 * Reproduces the defect fixed in `modules/customers/cli.ts`: the idempotency guard filtered
 * `customer_deal.title` with a plaintext `$in`, but that column is encryption-mapped
 * (`modules/customers/encryption.ts`). Decryption happens on load, not on filter, so the
 * predicate reached Postgres as written, compared against ciphertext, matched nothing, and
 * raised nothing — the guard fell through and every re-run duplicated the whole example batch.
 *
 * Why this needs an integration test rather than a unit test: the bug *is* the encryption
 * boundary. A unit test has to mock the decryption helper, which is precisely the component
 * that was broken, so it can only prove the guard calls a helper — never that the guard works
 * against a real encrypted column. This exercises the real CLI, a real database, and a real
 * derived-key KMS.
 *
 * Verified-against-source contract (`modules/customers/cli.ts`, `seed-examples` command):
 * - seeding an untouched organization logs `Customer example data seeded for organization <id>`
 * - a re-run whose guard fires logs `Customer example data already present; skipping`
 * so the second run's stdout is a direct oracle for the guard, with no row counting needed.
 *
 * Two preconditions have to hold or this test passes vacuously, so both are asserted rather than
 * assumed:
 *
 * 1. **A real KMS.** Without one the runtime falls back to a noop provider that stores plaintext.
 *    `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` selects the derived-key KMS
 *    (`shared/lib/encryption/kms.ts`, `createKmsService`) so mapped columns are genuinely encrypted.
 * 2. **An active encryption map row.** `TenantDataEncryptionService` resolves which fields to
 *    encrypt from the `encryption_maps` table, scoped by `(entity_id, tenant_id, organization_id)`
 *    (`shared/lib/encryption/tenantDataEncryptionService.ts:223`). A freshly created organization has
 *    no such row, so `mercato entities seed-encryption` must run first — an earlier draft of this
 *    test omitted it and passed even against the unfixed guard, proving nothing.
 *
 * The seed commands share the runner’s encryption key so the app can decrypt rows
 * retained after the fixture organization is soft-deleted.
 */

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..');
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js');
const appDir = path.join(repoRoot, 'apps', 'mercato');

const ENCRYPTION_ENV = {
  TENANT_DATA_ENCRYPTION: 'yes',
  ALLOW_DERIVED_KMS_FALLBACK: 'true',
};

const cliEnv: NodeJS.ProcessEnv = {
  ...process.env,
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
  return execFileSync(process.execPath, [cliBin, ...args], {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 60_000,
    env: cliEnv,
  });
}

function runSeedExamples(tenantId: string, organizationId: string): string {
  return runMercato(['customers', 'seed-examples', '--tenant', tenantId, '--org', organizationId]);
}

/**
 * Activates the module encryption maps for this tenant/organization and proves they are active.
 * Without this the deal title is stored as plaintext and the defect cannot manifest.
 */
function activateEncryptionMaps(tenantId: string, organizationId: string): void {
  const output = runMercato(['entities', 'seed-encryption', '--tenant', tenantId, '--org', organizationId]);
  expect(
    output,
    'TENANT_DATA_ENCRYPTION must be active for this test to mean anything — the CLI reported it disabled',
  ).not.toContain('TENANT_DATA_ENCRYPTION is disabled');
  expect(output, 'encryption maps should be seeded for the target scope').toContain('Encryption maps seeded');
  expect(
    output,
    'the customer_deal map must be among the seeded maps, since its title column is the one under test',
  ).toContain('customers:customer_deal');
}

test.describe('customers seed-examples idempotency under encryption', () => {
  test('declines to re-seed an organization that already has the example data', async ({ request }) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const { tenantId } = getTokenScope(token);
    expect(tenantId, 'admin token should carry a tenant id').toBeTruthy();

    const organizationId = await createOrganizationFixture(request, token, {
      name: `TC-CUSTOMERS-SEED-001 ${Date.now()}`,
      tenantId,
    });

    try {
      activateEncryptionMaps(tenantId, organizationId);

      const firstRun = runSeedExamples(tenantId, organizationId);
      expect(
        firstRun,
        'first run against an untouched organization should seed the example data',
      ).toContain('Customer example data seeded for organization');

      const secondRun = runSeedExamples(tenantId, organizationId);
      expect(
        secondRun,
        'second run must detect the existing example deals through the encrypted title column and skip; '
          + 'seeding again is the duplication defect this test guards',
      ).toContain('Customer example data already present; skipping');
      expect(
        secondRun,
        'second run must not report seeding a second batch',
      ).not.toContain('Customer example data seeded for organization');
    } finally {
      await deleteOrganizationIfExists(request, token, organizationId);
    }
  });

  test('reports the example data as present when the same organization is seeded repeatedly', async ({ request }) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const { tenantId } = getTokenScope(token);

    const organizationId = await createOrganizationFixture(request, token, {
      name: `TC-CUSTOMERS-SEED-001-repeat ${Date.now()}`,
      tenantId,
    });

    try {
      activateEncryptionMaps(tenantId, organizationId);
      runSeedExamples(tenantId, organizationId);

      // Two further runs: a guard that only worked by accident on the first repeat would show up here.
      for (const attempt of [2, 3]) {
        const output = runSeedExamples(tenantId, organizationId);
        expect(output, `run ${attempt} should still skip`).toContain('already present; skipping');
      }
    } finally {
      await deleteOrganizationIfExists(request, token, organizationId);
    }
  });
});

test('seed-perf validates tenant ownership and resumes an encrypted dataset without adding rows', async ({ request }) => {
  test.slow();
  const token = await getAuthToken(request, 'admin');
  const { tenantId, userId } = getTokenScope(token);
  expect(tenantId).toBeTruthy();
  expect(userId).toBeTruthy();

  const suffix = randomUUID();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-customers-seed-perf-'));
  const output = path.join(directory, 'output');
  const ownersFile = path.join(directory, 'owners.json');
  const foreignTenantId = randomUUID();
  const foreignUserId = randomUUID();
  let organizationId: string | null = null;

  try {
    organizationId = await createOrganizationFixture(request, token, { name: `Perf seed ${suffix}`, tenantId });
    const seedArgs = [
      'customers', 'seed-perf', '--tier', 'XS', '--scale', '0.005', '--batch', '4',
      '--anchor', '2026-11-26', '--owners-file', ownersFile, '--out-dir', output,
    ];
    const readRows = () => withClient(async (client) => (await client.query<{
      id: string;
      display_name: string;
      owner_user_id: string;
    }>(
      'select id, display_name, owner_user_id from customer_entities where tenant_id = $1 and organization_id = $2 order by id',
      [tenantId, organizationId],
    )).rows);
    const runRejected = (args: string[]) => spawnSync(process.execPath, [cliBin, ...args], {
      cwd: appDir, encoding: 'utf8', env: cliEnv, timeout: 15_000,
    });

    await withClient(async (client) => {
      await client.query('insert into tenants (id, name, created_at, updated_at) values ($1, $2, now(), now())', [foreignTenantId, `Perf seed control ${suffix}`]);
      await client.query(
        'insert into users (id, tenant_id, email, created_at) values ($1, $2, $3, now())',
        [foreignUserId, foreignTenantId, `perf-seed-${suffix}@example.test`],
      );
    });

    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: foreignUserId }] }));
    const rejectedOwner = runRejected([...seedArgs, '--tenant', tenantId, '--org', organizationId]);
    expect(rejectedOwner.status).toBe(2);
    expect(rejectedOwner.stderr).toContain('Every owner must be an existing user of the selected tenant');
    const rejectedScope = runRejected([...seedArgs, '--tenant', foreignTenantId, '--org', organizationId]);
    expect(rejectedScope.status).not.toBe(0);
    expect(rejectedScope.stderr).toMatch(/organization must.*belong|Database CLI tenant binding is unavailable/i);
    expect(await readRows()).toEqual([]);

    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId }] }));
    activateEncryptionMaps(tenantId, organizationId);
    const validArgs = [...seedArgs, '--tenant', tenantId, '--org', organizationId];
    expect(runMercato(validArgs)).toContain('verification passed');
    const seeded = await readRows();
    expect(seeded).toHaveLength(10);
    expect(seeded.every((row) => row.owner_user_id === userId && isEncryptedPayloadShape(row.display_name))).toBe(true);
    const manifest = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8')) as unknown;
    expect(manifest).toMatchObject({ tenantId, organizationId, counts: { customer_entities: 10 } });

    expect(runMercato([...validArgs, '--resume'])).toContain('resuming at entity 10/10');
    expect(await readRows()).toEqual(seeded);

    // Base-version pre-migration checkpoint (with inputsChecksum, flat nextEntityIndex, no identity.suite)
    // alongside a partial pre-migration SHA-1 dataset: --resume is rejected without mutating rows, and
    // a fresh --allow-non-empty run against the same profile/seed collides via the dual-ID probe.
    const legacySeed = 99;
    const legacyDigest = createHash('sha1')
      .update(`perf-v1|${legacySeed}|${tenantId}|${organizationId}|entity|0`)
      .digest('hex');
    const legacyVariant = ((parseInt(legacyDigest.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
    const legacyEntity0Id = [
      legacyDigest.slice(0, 8),
      legacyDigest.slice(8, 12),
      `5${legacyDigest.slice(13, 16)}`,
      `${legacyVariant}${legacyDigest.slice(18, 20)}`,
      legacyDigest.slice(20, 32),
    ].join('-');
    const legacyOutDir = path.join(directory, 'legacy-out');
    await mkdir(legacyOutDir, { recursive: true });
    await writeFile(
      path.join(legacyOutDir, 'seed-state.json'),
      JSON.stringify({
        version: 1,
        identity: {
          profile: 'perf-v1',
          tier: 'XS',
          seed: legacySeed,
          anchor: '2026-11-26',
          scale: 0.005,
          tenantId,
          organizationId,
          entityCount: 10,
        },
        nextEntityIndex: 4,
        counts: { customer_entities: 4 },
        baseline: { customer_entities: 0 },
        inputsChecksum: 'a'.repeat(64),
        startedAt: '2026-11-26T10:00:00Z',
        updatedAt: '2026-11-26T10:01:00Z',
        insertFinishedAt: null,
      }),
    );
    try {
      await withClient(async (client) => {
        await client.query(
          `insert into customer_entities (id, organization_id, tenant_id, kind, display_name, is_active, created_at, updated_at)
           values ($1, $2, $3, 'company', 'Legacy Seeded Co', true, now(), now())`,
          [legacyEntity0Id, organizationId, tenantId],
        );
      });
      const rowsWithLegacyPartial = await readRows();
      expect(rowsWithLegacyPartial).toHaveLength(seeded.length + 1);

      const rejectedLegacy = runRejected([
        'customers', 'seed-perf', '--tier', 'XS', '--scale', '0.005', '--batch', '4',
        '--seed', String(legacySeed), '--anchor', '2026-11-26', '--owners-file', ownersFile,
        '--out-dir', legacyOutDir, '--tenant', tenantId, '--org', organizationId, '--resume',
      ]);
      expect(rejectedLegacy.status).toBe(2);
      expect(rejectedLegacy.stderr).toContain('Pre-migration seed checkpoint');
      expect(await readRows()).toEqual(rowsWithLegacyPartial);

      const collisionOutDir = path.join(directory, 'collision-out');
      const rejectedCollision = runRejected([
        'customers', 'seed-perf', '--tier', 'XS', '--scale', '0.005', '--batch', '4',
        '--seed', String(legacySeed), '--anchor', '2026-11-26', '--owners-file', ownersFile,
        '--out-dir', collisionOutDir, '--tenant', tenantId, '--org', organizationId, '--allow-non-empty',
      ]);
      expect(rejectedCollision.status).toBe(2);
      expect(rejectedCollision.stderr).toContain('This profile and seed already have rows in the selected scope');
      expect(await readRows()).toEqual(rowsWithLegacyPartial);
    } finally {
      await withClient(async (client) => {
        await client.query('delete from customer_entities where id = $1 and tenant_id = $2', [legacyEntity0Id, tenantId]);
      });
    }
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
