import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import {
  createCustomerCompanyFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures';
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  createCustomerGroupTermsFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
  PRICES_PATH,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';
import {
  BUYER_THREAD_PATH,
  SETTINGS_PATH,
  THREADS_PATH,
  buyerCall,
  call,
  createActor,
  deleteConversationRows,
  deleteSettingsFixtures,
  type Actor,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'catalog', 'customer_accounts', 'customer_groups', 'customers'],
};

/**
 * TC-ASSIST-012: the pricing identity of a proposal for an identified buyer (spec §10.2 "Pricing
 * identity" and the "Relink regression" / "Relink price kind" cases). A portal user buys for
 * company A, a member of group A whose terms price at kind A; company A holds its own contract
 * row of the product (the `customerOverlayId` of its buyer digest). Company B is a member of group
 * B, priced at kind B. The rep has no price kind or group of its own. After the buyer opened a
 * thread on an identified basket, the CRM link of the portal user is moved to company B through
 * the admin API, so the basket's stored `customer_id` is stale when the rep authors and re-authors.
 * A second portal user, linked to company B from the start, is the control for the relinked one.
 * A proposal cart's `buyer_digest` is the trusted `resolveForBuyer` fingerprint, which has no locale
 * or channel segment and is never equal to a storefront basket's `StoreContext.digest` (SPEC-029
 * §6.3), so it is compared with the control buyer's proposal, and every other identity column with
 * the buyer's own basket. Every fixture lives in a fresh tenant and goes through public or admin APIs.
 */
const PRICE_KINDS_PATH = '/api/catalog/price-kinds';
const CUSTOMER_USERS_PATH = '/api/customer_accounts/admin/users';
const proposalsPath = (threadId: string) => `${THREADS_PATH}/${threadId}/proposals`;
const reauthorPath = (proposalId: string) => `/api/assisted_selling/proposals/${proposalId}/reauthor`;

const AUTHOR_FEATURES = ['assisted_selling.proposals.author', 'cart.proposals.author', 'assisted_selling.threads.view', 'cart.proposals.view'];

type ProposalSnapshot = { proposalId: string; proposalCartId: string };
type PricingRow = { unit_price_net: string | null; tax_rate: string | null; price_row_id: string | null };
type CartIdentity = {
  customer_id: string | null;
  customer_ids: string[] | null;
  customer_user_id: string | null;
  customer_group_ids: string[] | null;
  price_kind_id: string | null;
  tax_mode: string | null;
  buyer_digest: string;
};

function newKey(): string {
  return `qa-as12-${randomUUID()}`;
}

async function cartLinePricing(cartId: string, productId: string): Promise<PricingRow> {
  return withClient(async (client) => {
    const { rows } = await client.query<PricingRow>(
      `select unit_price_net::text as unit_price_net, tax_rate::text as tax_rate, price_row_id
         from cart_lines where cart_id = $1 and product_id = $2 and deleted_at is null`,
      [cartId, productId],
    );
    expect(rows, `cart ${cartId} should hold one line of ${productId}`).toHaveLength(1);
    return rows[0];
  });
}

async function cartIdentity(cartId: string): Promise<CartIdentity> {
  return withClient(async (client) => {
    const { rows } = await client.query<CartIdentity>(
      `select customer_id, customer_ids, customer_user_id, customer_group_ids, price_kind_id, tax_mode, buyer_digest
         from carts where id = $1`,
      [cartId],
    );
    expect(rows[0], `cart ${cartId} should exist`).toBeTruthy();
    return rows[0];
  });
}

async function supersededBy(proposalId: string): Promise<string | null> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ superseded_by_proposal_id: string | null }>(
      `select superseded_by_proposal_id from assisted_selling_proposals where id = $1`,
      [proposalId],
    );
    return rows[0]?.superseded_by_proposal_id ?? null;
  });
}

async function postForId(request: APIRequestContext, token: string, path: string, data: Json, label: string): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data });
  expect(response.status(), `${label} create should be 201 (${await response.text()})`).toBe(201);
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `${label} should return an id`);
}

function pricingIdentity(identity: CartIdentity) {
  return {
    customer_id: identity.customer_id,
    customer_ids: identity.customer_ids,
    customer_user_id: identity.customer_user_id,
    customer_group_ids: identity.customer_group_ids,
    price_kind_id: identity.price_kind_id,
    tax_mode: identity.tax_mode,
  };
}

test.describe('TC-ASSIST-012: proposal pricing identity of an identified buyer and a CRM relink', () => {
  let superadminToken = '';
  let tenantActor: SecondTenantCartActor | null = null;
  let rep: Actor | null = null;
  let store: CartStorefrontFixture | null = null;
  let product: CartProductFixture | null = null;
  let buyer: CustomerUserFixture | null = null;
  let controlBuyer: CustomerUserFixture | null = null;
  const priceKindIds: string[] = [];
  const groupIds: string[] = [];
  const membershipIds: string[] = [];
  const companyIds: string[] = [];
  let kindA = '';
  let kindB = '';
  let groupA = '';
  let groupB = '';
  let companyA = '';
  let companyB = '';
  let contractRowA = '';
  let generalRowB = '';

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    tenantActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    const { tenantId, organizationId, token } = tenantActor;
    rep = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: AUTHOR_FEATURES, stamp, label: 'a12-rep',
    });

    store = await createCartStorefrontFixture(request, token);
    const saved = await call(request, 'PUT', SETTINGS_PATH(store.storeId), token, { data: { mode: 'rep' } });
    expect(saved.status, `settings save should be 200 (${saved.text})`).toBe(200);
    product = await createCartProductFixture(request, token, { stamp, label: 'a12-contract', salesChannelId: store.salesChannelId, unitPriceNet: 20, unitPriceGross: 24.6, taxRate: 23 });

    const priceKind = async (suffix: string) => {
      const id = await postForId(
        request,
        token,
        PRICE_KINDS_PATH,
        { code: `qa_as12_${suffix}_${stamp}`.replace(/-/g, '_').toLowerCase(), title: `QA Assist12 ${suffix} ${stamp}`, displayMode: 'excluding-tax' },
        `price kind ${suffix}`,
      );
      priceKindIds.push(id);
      return id;
    };
    kindA = await priceKind('a');
    kindB = await priceKind('b');

    const group = async (suffix: string, priceKindId: string) => {
      const id = await createCustomerGroupFixture(request, token, { code: `qa-as12-${suffix}-${stamp}`.toLowerCase(), name: `QA Assist12 ${suffix} ${stamp}`, kind: 'b2b' });
      groupIds.push(id);
      await createCustomerGroupTermsFixture(request, token, { groupId: id, priceKindId });
      return id;
    };
    groupA = await group('a', kindA);
    groupB = await group('b', kindB);

    companyA = await createCustomerCompanyFixture(request, token, `QA Assist12 Company A ${stamp}`);
    companyIds.push(companyA);
    companyB = await createCustomerCompanyFixture(request, token, `QA Assist12 Company B ${stamp}`);
    companyIds.push(companyB);
    membershipIds.push(await createCustomerGroupMembershipFixture(request, token, { groupId: groupA, customerId: companyA }));
    membershipIds.push(await createCustomerGroupMembershipFixture(request, token, { groupId: groupB, customerId: companyB }));

    const priceRow = (data: Json, label: string) =>
      postForId(request, token, PRICES_PATH, { productId: product!.productId, currencyCode: 'EUR', taxRate: 23, ...data }, label);
    await priceRow({ priceKindId: kindA, unitPriceNet: 15, unitPriceGross: 18.45 }, 'kind A row');
    contractRowA = await priceRow({ priceKindId: kindA, customerId: companyA, unitPriceNet: 11, unitPriceGross: 13.53 }, 'company A contract row');
    generalRowB = await priceRow({ priceKindId: kindB, unitPriceNet: 9, unitPriceGross: 11.07 }, 'kind B row');

    buyer = await createCustomerUserFixture(request, token, { displayName: `QA Assist12 Buyer ${stamp}`, customerEntityId: companyA });
    controlBuyer = await createCustomerUserFixture(request, token, { displayName: `QA Assist12 Control ${stamp}`, customerEntityId: companyB });
  });

  test.afterAll(async ({ request }) => {
    const tenantId = tenantActor?.tenantId ?? null;
    const token = tenantActor?.token ?? null;
    try {
      if (tenantId) {
        await deleteConversationRows({ tenantId });
        await deleteSettingsFixtures([store?.storeId]);
        await withClient(async (client) => {
          await client.query(`update carts set kind = 'basket', proposed_to_cart_id = null where tenant_id = $1 and kind = 'proposal'`, [tenantId]);
          await client.query(`delete from carts where tenant_id = $1`, [tenantId]);
        }).catch(() => undefined);
        await withClient(async (client) => {
          await client.query(`delete from action_logs where tenant_id = $1`, [tenantId]);
        }).catch(() => undefined);
      }
    } finally {
      await deleteCustomerUserFixture(request, token, buyer?.id ?? null);
      await deleteCustomerUserFixture(request, token, controlBuyer?.id ?? null);
      for (const id of membershipIds) await deleteCustomerGroupMembershipIfExists(request, token, id);
      for (const id of groupIds) await deleteCustomerGroupIfExists(request, token, id);
      for (const id of companyIds) await deleteCustomerCompanyFixture(request, token, id);
      await cleanupCartProductFixture(request, token, product);
      if (token) {
        for (const id of priceKindIds) {
          await apiRequest(request, 'DELETE', `${PRICE_KINDS_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined);
        }
      }
      await cleanupCartStorefrontFixture(request, token, store);
      if (rep) {
        await deleteUserIfExists(request, superadminToken, rep.userId);
        await deleteRoleIfExists(request, superadminToken, rep.roleId);
      }
      if (superadminToken) await cleanupSecondTenantCartActor(request, superadminToken, tenantActor);
    }
  });

  async function identifiedThread(request: APIRequestContext, user: CustomerUserFixture) {
    const host = store!.hostname;
    const session = await portalLogin(request, { email: user.email, password: user.password, tenantId: tenantActor!.tenantId });
    const cookie = portalCookieHeaders(session);
    const cart = await createStorefrontCart(host, cookie);
    const added = await cartStorefrontRequest(host, CART_LINES_PATH, { method: 'POST', cartToken: cart.token, headers: cookie, body: { productId: product!.productId, quantity: '2' } });
    expect(added.status, added.text).toBe(201);
    const opened = await buyerCall(host, 'POST', BUYER_THREAD_PATH, { cartToken: cart.token, headers: cookie });
    expect(opened.status, `buyer thread open should be 201 (${opened.text})`).toBe(201);
    return { ...cart, threadId: (opened.body.result as Json).threadId as string };
  }

  async function authorFor(request: APIRequestContext, threadId: string): Promise<ProposalSnapshot> {
    const created = await call(request, 'POST', proposalsPath(threadId), rep!.token, {
      data: { lines: [{ productId: product!.productId, quantity: '2' }], idempotencyKey: newKey() },
    });
    expect(created.status, `author should be 201 (${created.text})`).toBe(201);
    return created.body.result as ProposalSnapshot;
  }

  test('TC-ASSIST-012a: contract pricing for an identified buyer, then author and re-author after a relink to a company of another price kind', async ({ request }) => {
    test.setTimeout(240_000);
    const host = store!.hostname;
    const productId = product!.productId;

    const thread = await identifiedThread(request, buyer!);
    const basketBefore = await cartIdentity(thread.cartId);
    expect(basketBefore).toMatchObject({ customer_id: companyA, customer_user_id: buyer!.id, price_kind_id: kindA, customer_group_ids: [groupA] });
    const buyerLineBefore = await cartLinePricing(thread.cartId, productId);
    expect(buyerLineBefore.price_row_id, 'the identified buyer is priced at its own contract row').toBe(contractRowA);
    expect(Number(buyerLineBefore.unit_price_net)).toBe(11);

    const beforeRelink = await authorFor(request, thread.threadId);
    const beforeRelinkIdentity = await cartIdentity(beforeRelink.proposalCartId);
    expect(await cartLinePricing(beforeRelink.proposalCartId, productId), 'priced like the buyer, not the rep').toEqual(buyerLineBefore);
    expect(pricingIdentity(beforeRelinkIdentity)).toEqual(pricingIdentity(basketBefore));

    const relinked = await apiRequest(request, 'PUT', `${CUSTOMER_USERS_PATH}/${buyer!.id}`, { token: tenantActor!.token, data: { customerEntityId: companyB } });
    expect(relinked.status(), `relink should be 200 (${await relinked.text()})`).toBe(200);
    expect((await cartIdentity(thread.cartId)).customer_id, 'the basket keeps the stale customer until the buyer is back').toBe(companyA);

    const afterRelink = await authorFor(request, thread.threadId);
    const reauthored = await call(request, 'POST', reauthorPath(beforeRelink.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
    expect(reauthored.status, `re-author after the relink should be 201 (${reauthored.text})`).toBe(201);
    const successor = reauthored.body.result as ProposalSnapshot;
    expect(await supersededBy(beforeRelink.proposalId)).toBe(successor.proposalId);

    const newSession = await portalLogin(request, { email: buyer!.email, password: buyer!.password, tenantId: tenantActor!.tenantId });
    const current = await cartStorefrontRequest(host, CART_CURRENT_PATH, { method: 'GET', cartToken: thread.token, headers: portalCookieHeaders(newSession) });
    expect(current.status, current.text).toBe(200);
    const basketAfter = await cartIdentity(thread.cartId);
    expect(basketAfter).toMatchObject({ customer_id: companyB, customer_user_id: buyer!.id, price_kind_id: kindB, customer_group_ids: [groupB] });
    expect(basketAfter.buyer_digest).not.toBe(basketBefore.buyer_digest);
    const buyerLineAfter = await cartLinePricing(thread.cartId, productId);
    expect(buyerLineAfter.price_row_id, 'the relinked buyer is priced at the new company\'s kind').toBe(generalRowB);
    expect(Number(buyerLineAfter.unit_price_net)).toBe(9);

    const control = await identifiedThread(request, controlBuyer!);
    expect(await cartLinePricing(control.cartId, productId), 'a buyer linked to company B from the start is priced the same').toEqual(buyerLineAfter);
    const controlProposal = await authorFor(request, control.threadId);
    const controlIdentity = await cartIdentity(controlProposal.proposalCartId);

    for (const [label, snapshot] of [['author', afterRelink], ['re-author', successor]] as const) {
      const identity = await cartIdentity(snapshot.proposalCartId);
      expect(await cartLinePricing(snapshot.proposalCartId, productId), `${label} after the relink prices like the newly linked buyer`).toEqual(buyerLineAfter);
      expect(pricingIdentity(identity), `${label} stores the newly linked buyer's identity`).toEqual(pricingIdentity(basketAfter));
      expect(identity.buyer_digest, `${label} stores the newly linked buyer's digest`).toBe(controlIdentity.buyer_digest);
      expect(identity.buyer_digest).not.toBe(beforeRelinkIdentity.buyer_digest);
    }
    expect(await cartLinePricing(beforeRelink.proposalCartId, productId), 'the proposal authored before the relink keeps its contract price').toEqual(buyerLineBefore);
  });
});
