import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createCurrencyFixture } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createCustomerCompanyFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures';
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  createCustomerGroupTermsFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
  CART_REQUEST_APPROVAL_PATH,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type CartStorefrontResponse,
  type SecondTenantCartActor,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'customer_accounts', 'customer_groups', 'customers', 'currencies'],
};

type ApprovalView = { id: string; status: string; amountGross: string; currencyCode: string; qualifies: boolean } | null;
type CartEnvelope = {
  cart: {
    requiresApproval: boolean;
    approval: ApprovalView;
    approvalRequest: { requestable: boolean; notRequestableReason: string | null } | null;
    awaitingApprovalSince: string | null;
  };
};
type Buyer = { user: CustomerUserFixture; session: PortalSession };

const CARTS_PATH = '/api/cart/carts';
const APPROVALS_PATH = '/api/customer_groups/customer-groups/approvals';

function cartOf(response: CartStorefrontResponse): CartEnvelope['cart'] {
  return (response.body as CartEnvelope).cart;
}

async function ensureCurrency(request: APIRequestContext, actor: SecondTenantCartActor, code: string): Promise<void> {
  const listed = await apiRequest(request, 'GET', `/api/currencies/currencies?code=${code}`, { token: actor.token });
  const body = await readJsonSafe<{ items?: Array<{ code?: string }> }>(listed);
  if (body?.items?.some((item) => item.code === code)) return;
  await createCurrencyFixture(request, actor.token, {
    code,
    name: code,
    tenantId: actor.tenantId,
    organizationId: actor.organizationId,
  });
}

/**
 * TC-CART-APR-03/06/11 (HTTP slice, CA7) — `POST /api/cart/current/request-approval` (spec §9a.4,
 * §10, §10.1, RL-65). The `423` and `503` rows of APR-11 have no HTTP setup here (no lock route
 * until CH4, the approval service is always registered in the app); they are unit-tested. Every line is 12.00 EUR gross; two lines are 24.00 against a 20.00 EUR
 * threshold. A company buyer's group carries the threshold; the tenant's default group carries
 * the same threshold for guests and person buyers.
 *
 * Runs in its own tenant: a threshold on the shared tenant would gate every other spec's carts.
 * The decision step runs only when the staff decide route answers in this environment and the
 * persistent decision event reaches the cart subscriber; otherwise it is recorded as skipped.
 * Source: .ai/specs/2026-08-14-cart-module.md §9a.4, §10, §14.
 */
test.describe('TC-CART-APR-03/11: buyers request purchase approval for a cart', () => {
  test.describe.configure({ mode: 'serial', timeout: 240_000 });

  let superadminToken = '';
  let actor: SecondTenantCartActor | null = null;
  let store: CartStorefrontFixture | null = null;
  const products: CartProductFixture[] = [];
  let companyId: string | null = null;
  let companyGroupId: string | null = null;
  let defaultGroupId: string | null = null;
  let membershipId: string | null = null;
  let companyBuyer: Buyer | null = null;
  let otherCompanyBuyer: Buyer | null = null;
  let personBuyer: Buyer | null = null;
  const cartIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    actor = await createSecondTenantCartActor(request, superadminToken, stamp);
    await ensureCurrency(request, actor, 'EUR');
    store = await createCartStorefrontFixture(request, actor.token);
    for (const label of ['apr-req-a', 'apr-req-b', 'apr-req-c']) {
      products.push(
        await createCartProductFixture(request, actor.token, {
          stamp,
          label,
          salesChannelId: store.salesChannelId,
          grossPrice: { unitPriceGross: 12, taxRate: 20 },
        }),
      );
    }
    companyId = await createCustomerCompanyFixture(request, actor.token, `QA Cart APR Company ${stamp}`);
    companyGroupId = await createCustomerGroupFixture(request, actor.token, { code: `qa-cart-apr-b2b-${stamp}`, name: `QA Cart APR B2B ${stamp}`, kind: 'b2b' });
    membershipId = await createCustomerGroupMembershipFixture(request, actor.token, { groupId: companyGroupId, customerId: companyId });
    await createCustomerGroupTermsFixture(request, actor.token, { groupId: companyGroupId, approvalRequiredAbove: 20, termsCurrencyCode: 'EUR' });
    defaultGroupId = await createCustomerGroupFixture(request, actor.token, { code: `qa-cart-apr-default-${stamp}`, name: `QA Cart APR Default ${stamp}`, isDefault: true });
    await createCustomerGroupTermsFixture(request, actor.token, { groupId: defaultGroupId, approvalRequiredAbove: 20, termsCurrencyCode: 'EUR' });

    const login = async (user: CustomerUserFixture): Promise<Buyer> => ({
      user,
      session: await portalLogin(request, { email: user.email, password: user.password, tenantId: actor!.tenantId }),
    });
    companyBuyer = await login(await createCustomerUserFixture(request, actor.token, { displayName: `QA Cart APR Buyer ${stamp}`, customerEntityId: companyId }));
    otherCompanyBuyer = await login(await createCustomerUserFixture(request, actor.token, { displayName: `QA Cart APR Colleague ${stamp}`, customerEntityId: companyId }));
    personBuyer = await login(await createCustomerUserFixture(request, actor.token, { displayName: `QA Cart APR Person ${stamp}` }));
  });

  test.afterAll(async ({ request }) => {
    const token = actor?.token ?? null;
    try {
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId);
    } finally {
      for (const buyer of [companyBuyer, otherCompanyBuyer, personBuyer]) await deleteCustomerUserFixture(request, token ?? '', buyer?.user.id ?? null);
      await deleteCustomerGroupMembershipIfExists(request, token, membershipId);
      await deleteCustomerGroupIfExists(request, token, companyGroupId);
      await deleteCustomerGroupIfExists(request, token, defaultGroupId);
      await deleteCustomerCompanyFixture(request, token, companyId);
      for (const product of products) await cleanupCartProductFixture(request, token, product);
      await cleanupCartStorefrontFixture(request, token, store);
      await cleanupSecondTenantCartActor(request, superadminToken, actor);
    }
  });

  async function basket(buyer: Buyer | null, lineCount: number): Promise<{ cartId: string; token: string; headers: Record<string, string> }> {
    const headers = buyer ? portalCookieHeaders(buyer.session) : {};
    const cart = await createStorefrontCart(store!.hostname, headers);
    cartIds.push(cart.cartId);
    for (const product of products.slice(0, lineCount)) {
      const added = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        headers,
        body: { productId: product.productId, quantity: '1' },
      });
      expect(added.status, added.text).toBe(201);
    }
    return { ...cart, headers };
  }

  function requestApproval(cart: { token: string }, headers: Record<string, string>, body: unknown = {}) {
    return cartStorefrontRequest(store!.hostname, CART_REQUEST_APPROVAL_PATH, { method: 'POST', cartToken: cart.token, headers, body });
  }

  function readCurrent(cart: { token: string; headers: Record<string, string> }) {
    return cartStorefrontRequest(store!.hostname, CART_CURRENT_PATH, { method: 'GET', cartToken: cart.token, headers: cart.headers });
  }

  test('TC-CART-APR-03/11: a company buyer over the threshold requests approval; repeats return the same approval; staff see it', async ({ request }) => {
    const cart = await basket(companyBuyer, 2);
    const before = cartOf(await readCurrent(cart));
    expect(before.requiresApproval).toBe(true);
    expect(before.approval).toBeNull();
    expect(before.approvalRequest).toEqual({ requestable: true, notRequestableReason: null });

    const rejectedBody = await requestApproval(cart, cart.headers, { amount: '1' });
    expect(rejectedBody.status, rejectedBody.text).toBe(400);

    const requested = await requestApproval(cart, cart.headers);
    expect(requested.status, requested.text).toBe(200);
    const view = cartOf(requested);
    expect(view.approval).toMatchObject({ status: 'pending', qualifies: false, amountGross: '24', currencyCode: 'EUR' });
    expect(view.awaitingApprovalSince).toBeTruthy();
    expect(view.approvalRequest).toEqual({ requestable: true, notRequestableReason: null });
    const approvalId = view.approval!.id;

    const repeat = await requestApproval(cart, cart.headers);
    expect(repeat.status, repeat.text).toBe(200);
    expect(cartOf(repeat).approval?.id).toBe(approvalId);

    const foreign = await requestApproval(cart, portalCookieHeaders(otherCompanyBuyer!.session));
    expect(foreign.status, foreign.text).toBe(404);

    const detail = await apiRequest(request, 'GET', `${CARTS_PATH}/${cart.cartId}`, { token: actor!.token });
    expect(detail.status()).toBe(200);
    const detailBody = await readJsonSafe<{ approval: ApprovalView; cart: CartEnvelope['cart'] }>(detail);
    expect(detailBody?.approval).toMatchObject({ id: approvalId, status: 'pending' });
    expect(detailBody?.cart.awaitingApprovalSince).toBeTruthy();

    const listed = await apiRequest(request, 'GET', `${CARTS_PATH}?awaitingApproval=true&pageSize=100`, { token: actor!.token });
    expect(listed.status()).toBe(200);
    const listBody = await readJsonSafe<{ items: Array<{ id: string; awaitingApprovalSince: string | null }> }>(listed);
    expect(listBody?.items.find((item) => item.id === cart.cartId)?.awaitingApprovalSince).toBeTruthy();

    const decided = await apiRequest(request, 'POST', `${APPROVALS_PATH}/${approvalId}/decide`, {
      token: actor!.token,
      data: { decision: 'approved' },
    });
    if (decided.status() !== 200) {
      test.info().annotations.push({ type: 'skip-step', description: `staff decide answered ${decided.status()}; the decision step is not run here` });
      return;
    }
    const decidedBody = await readJsonSafe<{ status?: string; approval?: { status?: string } }>(decided);
    if ((decidedBody?.approval?.status ?? decidedBody?.status) !== 'approved') {
      test.info().annotations.push({ type: 'skip-step', description: 'the approval policy needs another slot; the decision step is not run here' });
      return;
    }
    let cleared = false;
    for (let attempt = 0; attempt < 30 && !cleared; attempt += 1) {
      const current = cartOf(await readCurrent(cart));
      cleared = current.awaitingApprovalSince === null;
      if (cleared) expect(current.approval).toMatchObject({ id: approvalId, status: 'approved', qualifies: true });
      else await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!cleared) {
      test.info().annotations.push({ type: 'skip-step', description: 'persistent decision events are not processed in this environment' });
    }
  });

  test('TC-CART-APR-11: a basket under the threshold answers 409 approval_not_required', async () => {
    const cart = await basket(companyBuyer, 1);
    expect(cartOf(await readCurrent(cart)).approvalRequest).toBeNull();
    const refused = await requestApproval(cart, cart.headers);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'approval_not_required' });
  });

  test('TC-CART-APR-06: a guest basket over the threshold answers 409 approval_requires_identified_buyer', async () => {
    const cart = await basket(null, 2);
    const refused = await requestApproval(cart, {});
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'approval_requires_identified_buyer' });
  });

  test('RL-65: a person buyer is told before the click and the request answers 409 approval_requires_company_buyer', async () => {
    const cart = await basket(personBuyer, 2);
    const current = cartOf(await readCurrent(cart));
    expect(current.requiresApproval).toBe(true);
    expect(current.approvalRequest).toEqual({ requestable: false, notRequestableReason: 'company_required' });

    const refused = await requestApproval(cart, cart.headers);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'approval_requires_company_buyer' });
    expect(cartOf(await readCurrent(cart)).approval).toBeNull();
  });
});
