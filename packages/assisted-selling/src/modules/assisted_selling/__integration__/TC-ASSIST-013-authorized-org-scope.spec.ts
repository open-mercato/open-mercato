import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';
import {
  SETTINGS_PATH,
  THREADS_PATH,
  createActor,
  deleteConversationRows,
  deleteSettingsFixtures,
  insertProposalFixture,
  setMode,
  threadRowsForCart,
  type Actor,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'ecommerce', 'cart', 'assisted_selling'],
};

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value);
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  );
}

async function rawCall(
  request: APIRequestContext,
  method: string,
  path: string,
  options: { token: string; selectedOrgId?: string; data?: unknown },
): Promise<APIResponse> {
  if (options.selectedOrgId !== undefined) {
    return apiRequestWithSelectedOrg(request, method, path, {
      token: options.token,
      selectedOrgId: options.selectedOrgId,
      data: options.data,
    });
  }
  return apiRequest(request, method, path, {
    token: options.token,
    data: options.data,
    retryTransport: false,
  });
}

async function mintIsolatedToken(email: string, password: string): Promise<string> {
  return withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, email, password));
}

/**
 * TC-ASSIST-013: Enforce authorized organization scope across assisted_selling settings and staff routes.
 *
 * Verifies against the live app:
 * 1. A user with home org A and assisted_selling grants only in org B reads/writes org B settings
 *    and staff conversations strictly under org B, never falling back to home org A.
 * 2. Split-role users (non-assisted_selling visibility in org A, assisted_selling grants in org B)
 *    receive 403 when selecting org A or targeting org A stores.
 * 3. Unavailable/stale or inaccessible organization selections (`om_selected_org`) fail closed with
 *    422 (`organization_selection_invalid`), expiring the stale cookie on GET only and leaving
 *    settings/threads unmodified on writes.
 * 4. Explicitly empty organization scopes (`organizations: []`) fail closed with 403 across
 *    settings and staff routes.
 */
test('TC-ASSIST-013: assisted_selling enforces authorized organization scope across settings and staff routes', async () => {
  test.setTimeout(300_000);
  const stamp = `${uniqueStamp()}-${randomBytes(2).toString('hex')}`;
  const password = `QaAssistOrg1!${stamp}`;
  const staleOrgId = randomUUID();

  let superadminToken = '';
  let tenantActor: SecondTenantCartActor | null = null;
  let orgB: string | null = null;
  let orgC: string | null = null;
  let builderB: Actor | null = null;
  let storeA: CartStorefrontFixture | null = null;
  let storeB: CartStorefrontFixture | null = null;
  const cartIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdRoleIds: string[] = [];

  await withCredentialIsolatedRequest(async (adminReq) => {
    try {
      superadminToken = await getAuthToken(adminReq, 'superadmin');
      tenantActor = await createSecondTenantCartActor(adminReq, superadminToken, stamp);
      const { tenantId, organizationId: orgA } = tenantActor;

      orgB = await createOrganizationFixture(adminReq, superadminToken, {
        name: `QA ASSIST Scope OrgB ${stamp}`,
        tenantId,
      });
      orgC = await createOrganizationFixture(adminReq, superadminToken, {
        name: `QA ASSIST Scope OrgC ${stamp}`,
        tenantId,
      });

      builderB = await createActor(adminReq, superadminToken, {
        tenantId,
        organizationId: orgB,
        organizations: [orgB],
        features: ['*'],
        stamp,
        label: 'scope-builder-b',
      });

      storeA = await createCartStorefrontFixture(adminReq, tenantActor.token);
      storeB = await createCartStorefrontFixture(adminReq, builderB.token);
      await setMode(adminReq, tenantActor.token, storeA.storeId, 'rep');
      await setMode(adminReq, builderB.token, storeB.storeId, 'rep');

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(adminReq, superadminToken, {
          name: `QA ASSIST Scope ${label} ${stamp}`,
          tenantId,
        });
        createdRoleIds.push(roleId);
        await setRoleAclFeatures(adminReq, superadminToken, { roleId, features, organizations });
        return roleId;
      };

      const createScopedUser = async (label: string, roleIds: string[]) => {
        const email = `qa-assist-scope-${label}-${stamp}@test.invalid`.toLowerCase();
        const userId = await createUserFixture(adminReq, superadminToken, {
          email,
          password,
          organizationId: orgA,
          roles: roleIds,
          name: `QA Assist Scope ${label}`,
        });
        createdUserIds.push(userId);
        const token = await mintIsolatedToken(email, password);
        return { userId, token };
      };

      const roleOrgAVisibilityOnly = await createScopedRole(
        'orga-vis',
        ['directory.organizations.view', 'ecommerce.stores.view'],
        [orgA],
      );
      const roleOrgBFull = await createScopedRole(
        'orgb-full',
        ['assisted_selling.*', 'cart.*'],
        [orgB],
      );
      const roleEmptyScope = await createScopedRole(
        'empty-scope',
        ['assisted_selling.*', 'cart.*'],
        [],
      );

      // Every test user has home org A so any raw auth.orgId fallback targets org A.
      const orgBOnlyUser = await createScopedUser('orgb-only', [roleOrgBFull]);
      const splitRoleUser = await createScopedUser('split-role', [roleOrgAVisibilityOnly, roleOrgBFull]);
      const emptyScopeUser = await createScopedUser('empty-scope', [roleEmptyScope]);

      const { cartId: basketA } = await createStorefrontCart(storeA.hostname);
      const { cartId: basketB } = await createStorefrontCart(storeB.hostname);
      const { cartId: basketBForOpen } = await createStorefrontCart(storeB.hostname);
      cartIds.push(basketA, basketB, basketBForOpen);

      const openARes = await rawCall(adminReq, 'POST', THREADS_PATH, {
        token: tenantActor.token,
        selectedOrgId: orgA,
        data: { cartId: basketA, message: 'Seed org A thread' },
      });
      expect(openARes.status(), 'seeding org A thread should succeed').toBe(201);
      const threadAId = ((await readJsonSafe<Json>(openARes))?.result as Json).threadId as string;

      const openBRes = await rawCall(adminReq, 'POST', THREADS_PATH, {
        token: builderB.token,
        selectedOrgId: orgB,
        data: { cartId: basketB, message: 'Seed org B thread' },
      });
      expect(openBRes.status(), 'seeding org B thread should succeed').toBe(201);
      const threadBId = ((await readJsonSafe<Json>(openBRes))?.result as Json).threadId as string;

      const proposalAId = await insertProposalFixture({
        tenantId,
        organizationId: orgA,
        threadId: threadAId,
        targetCartId: basketA,
        authorId: tenantActor.userId,
        updatedSecondsAgo: 5,
      });
      const proposalBId = await insertProposalFixture({
        tenantId,
        organizationId: orgB,
        threadId: threadBId,
        targetCartId: basketB,
        authorId: builderB.userId,
        updatedSecondsAgo: 5,
      });

      await withCredentialIsolatedRequest(async (actorReq) => {
        await test.step('settings route enforces authorized org B scope and blocks home org A', async () => {
          const readOrgB = await rawCall(actorReq, 'GET', SETTINGS_PATH(storeB!.storeId), {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
          });
          expect(readOrgB.status()).toBe(200);

          const saveOrgB = await rawCall(actorReq, 'PUT', SETTINGS_PATH(storeB!.storeId), {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
            data: { mode: 'rep', idleCloseDays: 14 },
          });
          expect(saveOrgB.status()).toBe(200);
          expect((await readJsonSafe<Json>(saveOrgB))?.result).toMatchObject({
            storeId: storeB!.storeId,
            mode: 'rep',
            idleCloseDays: 14,
          });

          const auditRows = await withClient(async (client) => {
            const { rows } = await client.query<{ organizationId: string }>(
              `select logs.organization_id as "organizationId"
               from action_logs as logs
               join assisted_selling_store_settings as settings on logs.resource_id = settings.id::text
               where logs.resource_kind = 'assisted_selling.store_settings'
                 and settings.tenant_id = $1 and settings.store_id = $2`,
              [tenantId, storeB!.storeId],
            );
            return rows;
          });
          expect(auditRows.length).toBeGreaterThan(0);
          for (const row of auditRows) expect(row.organizationId).toBe(orgB);

          const readOrgA = await rawCall(actorReq, 'GET', SETTINGS_PATH(storeA!.storeId), {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
          });
          expect(readOrgA.status()).toBe(404);

          const saveOrgA = await rawCall(actorReq, 'PUT', SETTINGS_PATH(storeA!.storeId), {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
            data: { mode: 'off' },
          });
          expect(saveOrgA.status()).toBe(404);

          // Split-role user: org A store visible via ecommerce.stores.view -> 403, selecting org A -> 403.
          const splitOrgARead = await rawCall(actorReq, 'GET', SETTINGS_PATH(storeA!.storeId), {
            token: splitRoleUser.token,
            selectedOrgId: orgB!,
          });
          expect(splitOrgARead.status()).toBe(403);

          const splitSelectedOrgA = await rawCall(actorReq, 'PUT', SETTINGS_PATH(storeB!.storeId), {
            token: splitRoleUser.token,
            selectedOrgId: orgA,
            data: { mode: 'off' },
          });
          expect(splitSelectedOrgA.status()).toBe(403);
        });

        await test.step('staff thread and proposal routes enforce authorized org B scope and isolate home org A', async () => {
          const listRes = await rawCall(actorReq, 'GET', `${THREADS_PATH}?pageSize=100`, {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
          });
          expect(listRes.status()).toBe(200);
          const listedIds = (((await readJsonSafe<Json>(listRes))?.items ?? []) as Json[]).map((row) => row.id as string);
          expect(listedIds).toContain(threadBId);
          expect(listedIds).not.toContain(threadAId);

          // No cookie (home org A is NOT in allowedIds): must still stay in org B and never leak org A.
          const listNoCookie = await rawCall(actorReq, 'GET', `${THREADS_PATH}?pageSize=100`, {
            token: orgBOnlyUser.token,
          });
          expect(listNoCookie.status()).toBe(200);
          const noCookieIds = (((await readJsonSafe<Json>(listNoCookie))?.items ?? []) as Json[]).map((row) => row.id as string);
          expect(noCookieIds).toContain(threadBId);
          expect(noCookieIds).not.toContain(threadAId);

          const openForeignBasket = await rawCall(actorReq, 'POST', THREADS_PATH, {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
            data: { cartId: basketA },
          });
          expect(openForeignBasket.status()).toBe(404);

          const openOwnBasket = await rawCall(actorReq, 'POST', THREADS_PATH, {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
            data: { cartId: basketBForOpen, message: 'Authorized org B open' },
          });
          expect(openOwnBasket.status()).toBe(201);
          expect((await readJsonSafe<Json>(openOwnBasket))?.result).toMatchObject({ organizationId: orgB });
          expect((await threadRowsForCart(basketBForOpen))[0]?.organization_id).toBe(orgB);

          expect((await rawCall(actorReq, 'GET', `${THREADS_PATH}/${threadAId}`, {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
          })).status()).toBe(404);

          const detailB = await rawCall(actorReq, 'GET', `${THREADS_PATH}/${threadBId}`, {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
          });
          expect(detailB.status()).toBe(200);
          const threadBUpdatedAt = ((await readJsonSafe<Json>(detailB))?.thread as Json).updatedAt as string;

          for (const [path, data] of [
            [`${THREADS_PATH}/${threadAId}/join`, {}],
            [`${THREADS_PATH}/${threadAId}/leave`, {}],
            [`${THREADS_PATH}/${threadAId}/assign`, { updatedAt: threadBUpdatedAt }],
            [`${THREADS_PATH}/${threadAId}/messages`, { body: 'Cross-org message attempt' }],
            [`${THREADS_PATH}/${threadAId}/proposals`, { lines: [{ productId: randomUUID(), quantity: '1' }], idempotencyKey: `cross-${stamp}` }],
            [`/api/assisted_selling/proposals/${proposalAId}/withdraw`, {}],
            [`/api/assisted_selling/proposals/${proposalAId}/reauthor`, { idempotencyKey: `reauth-cross-${stamp}` }],
          ] as const) {
            const res = await rawCall(actorReq, 'POST', path, {
              token: orgBOnlyUser.token,
              selectedOrgId: orgB!,
              data,
            });
            expect(res.status(), `POST ${path} on home org A record must 404`).toBe(404);
          }

          // Split-role user selecting org A must get 403 on staff routes.
          for (const [method, path, data] of [
            ['GET', THREADS_PATH, undefined],
            ['POST', THREADS_PATH, { cartId: basketB }],
            ['GET', `${THREADS_PATH}/${threadBId}`, undefined],
            ['POST', `${THREADS_PATH}/${threadBId}/join`, {}],
          ] as const) {
            const res = await rawCall(actorReq, method, path, {
              token: splitRoleUser.token,
              selectedOrgId: orgA,
              data,
            });
            expect(res.status(), `${method} ${path} with unauthorized selected org A must 403`).toBe(403);
          }
        });

        await test.step('rejected organization selection fails closed with 422 and clears cookie only on GET', async () => {
          for (const badOrgId of [staleOrgId, orgC!]) {
            const getSettings = await rawCall(actorReq, 'GET', SETTINGS_PATH(storeB!.storeId), {
              token: orgBOnlyUser.token,
              selectedOrgId: badOrgId,
            });
            expect(getSettings.status(), `GET settings with rejected org ${badOrgId}`).toBe(422);
            expect(await readJsonSafe<Json>(getSettings)).toMatchObject({ code: 'organization_selection_invalid' });
            expect(hasExpiredSelectedOrgCookie(getSettings)).toBe(true);

            const putSettings = await rawCall(actorReq, 'PUT', SETTINGS_PATH(storeB!.storeId), {
              token: orgBOnlyUser.token,
              selectedOrgId: badOrgId,
              data: { mode: 'off' },
            });
            expect(putSettings.status(), `PUT settings with rejected org ${badOrgId}`).toBe(422);
            expect(await readJsonSafe<Json>(putSettings)).toMatchObject({ code: 'organization_selection_invalid' });
            expect(hasExpiredSelectedOrgCookie(putSettings)).toBe(false);

            const getThreads = await rawCall(actorReq, 'GET', THREADS_PATH, {
              token: orgBOnlyUser.token,
              selectedOrgId: badOrgId,
            });
            expect(getThreads.status(), `GET threads with rejected org ${badOrgId}`).toBe(422);
            expect(await readJsonSafe<Json>(getThreads)).toMatchObject({ code: 'organization_selection_invalid' });
            expect(hasExpiredSelectedOrgCookie(getThreads)).toBe(true);

            const getDetail = await rawCall(actorReq, 'GET', `${THREADS_PATH}/${threadBId}`, {
              token: orgBOnlyUser.token,
              selectedOrgId: badOrgId,
            });
            expect(getDetail.status(), `GET thread detail with rejected org ${badOrgId}`).toBe(422);
            expect(await readJsonSafe<Json>(getDetail)).toMatchObject({ code: 'organization_selection_invalid' });
            expect(hasExpiredSelectedOrgCookie(getDetail)).toBe(true);

            for (const [path, data] of [
              [THREADS_PATH, { cartId: basketB }],
              [`${THREADS_PATH}/${threadBId}/join`, {}],
              [`${THREADS_PATH}/${threadBId}/leave`, {}],
              [`${THREADS_PATH}/${threadBId}/assign`, { updatedAt: new Date().toISOString() }],
              [`${THREADS_PATH}/${threadBId}/messages`, { body: 'Should not post' }],
              [`${THREADS_PATH}/${threadBId}/proposals`, { lines: [{ productId: randomUUID(), quantity: '1' }], idempotencyKey: `rej-${badOrgId.slice(0, 8)}-${stamp}` }],
              [`/api/assisted_selling/proposals/${proposalBId}/withdraw`, {}],
              [`/api/assisted_selling/proposals/${proposalBId}/reauthor`, { idempotencyKey: `rej-re-${badOrgId.slice(0, 8)}-${stamp}` }],
            ] as const) {
              const postRes = await rawCall(actorReq, 'POST', path, {
                token: orgBOnlyUser.token,
                selectedOrgId: badOrgId,
                data,
              });
              expect(postRes.status(), `POST ${path} with rejected org ${badOrgId}`).toBe(422);
              expect(await readJsonSafe<Json>(postRes)).toMatchObject({ code: 'organization_selection_invalid' });
              expect(hasExpiredSelectedOrgCookie(postRes)).toBe(false);
            }
          }

          // Confirm rejected PUT did not mutate storeB settings.
          const verifyStoreB = await rawCall(actorReq, 'GET', SETTINGS_PATH(storeB!.storeId), {
            token: orgBOnlyUser.token,
            selectedOrgId: orgB!,
          });
          expect(verifyStoreB.status()).toBe(200);
          expect((await readJsonSafe<Json>(verifyStoreB))?.result).toMatchObject({ mode: 'rep', idleCloseDays: 14 });
        });

        await test.step('explicitly empty organization scope fails closed with 403 across settings and staff routes', async () => {
          for (const [method, path, data] of [
            ['GET', SETTINGS_PATH(storeA!.storeId), undefined],
            ['PUT', SETTINGS_PATH(storeA!.storeId), { mode: 'off' }],
            ['GET', SETTINGS_PATH(storeB!.storeId), undefined],
            ['PUT', SETTINGS_PATH(storeB!.storeId), { mode: 'off' }],
            ['GET', THREADS_PATH, undefined],
            ['POST', THREADS_PATH, { cartId: basketA }],
            ['GET', `${THREADS_PATH}/${threadAId}`, undefined],
            ['POST', `${THREADS_PATH}/${threadAId}/join`, {}],
            ['POST', `/api/assisted_selling/proposals/${proposalAId}/withdraw`, {}],
          ] as const) {
            const res = await rawCall(actorReq, method, path, {
              token: emptyScopeUser.token,
              data,
            });
            expect(res.status(), `${method} ${path} for empty-scope user must 403`).toBe(403);
          }
        });
      });
    } finally {
      await deleteConversationRows({ tenantId: tenantActor?.tenantId ?? null, cartIds }).catch(() => undefined);
      await deleteSettingsFixtures([storeA?.storeId, storeB?.storeId]).catch(() => undefined);
      for (const cartId of [...cartIds].reverse()) {
        await deleteCartRowIfExists(cartId).catch(() => undefined);
      }
      await cleanupCartStorefrontFixture(adminReq, builderB?.token ?? null, storeB).catch(() => undefined);
      await cleanupCartStorefrontFixture(adminReq, tenantActor?.token ?? null, storeA).catch(() => undefined);
      for (const userId of [...createdUserIds].reverse()) {
        await deleteUserIfExists(adminReq, superadminToken, userId).catch(() => undefined);
      }
      for (const roleId of [...createdRoleIds].reverse()) {
        await deleteRoleIfExists(adminReq, superadminToken, roleId).catch(() => undefined);
      }
      if (builderB) {
        await deleteUserIfExists(adminReq, superadminToken, builderB.userId).catch(() => undefined);
        await deleteRoleIfExists(adminReq, superadminToken, builderB.roleId).catch(() => undefined);
      }
      await deleteOrganizationIfExists(adminReq, superadminToken, orgC).catch(() => undefined);
      await deleteOrganizationIfExists(adminReq, superadminToken, orgB).catch(() => undefined);
      await cleanupSecondTenantCartActor(adminReq, superadminToken, tenantActor).catch(() => undefined);
    }
  });
});
