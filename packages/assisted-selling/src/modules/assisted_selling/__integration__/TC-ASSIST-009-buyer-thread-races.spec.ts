import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  cleanupCartStorefrontFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  deleteCartRowIfExists,
  type CartStorefrontFixture,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';
import {
  BUYER_MESSAGES_PATH,
  BUYER_THREAD_PATH,
  buyerCall,
  buyerParticipantRows,
  childRows,
  deleteConversationRows,
  deleteSettingsFixtures,
  openThread,
  setMode,
  threadRowsForCart,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'customer_accounts'],
};

/**
 * TC-ASSIST-009: concurrent buyer writes (spec §5.2, §6.2, step AS5). Two opens by one guest meet
 * the open-thread unique index and answer one `201` and one `200 alreadyOpen`; two first posts on a
 * staff-opened thread meet the participant unique index, retry once, and both land on one guest
 * participant.
 */
test('TC-ASSIST-009: concurrent buyer opens and first posts', async ({ request }) => {
  test.setTimeout(180_000);
  const adminToken = await getAuthToken(request, 'admin');
  const employeeToken = await getAuthToken(request, 'employee');
  let store: CartStorefrontFixture | null = null;
  const cartIds: string[] = [];

  try {
    store = await createCartStorefrontFixture(request, adminToken);
    await setMode(request, adminToken, store.storeId, 'rep');
    const hostname = store.hostname;

    await test.step('two concurrent POST /thread by one guest give one thread, one guest participant, one 201 and one 200', async () => {
      const guest = await createStorefrontCart(hostname);
      cartIds.push(guest.cartId);
      const results = await Promise.all([
        buyerCall(hostname, 'POST', BUYER_THREAD_PATH, { cartToken: guest.token }),
        buyerCall(hostname, 'POST', BUYER_THREAD_PATH, { cartToken: guest.token }),
      ]);
      expect(results.map((result) => result.status).sort(), results.map((result) => result.text).join(' | ')).toEqual([200, 201]);
      const threadIds = new Set(results.map((result) => (result.body.result as Json).threadId));
      expect(threadIds.size).toBe(1);
      const rows = await threadRowsForCart(guest.cartId);
      expect(rows).toHaveLength(1);
      expect(await buyerParticipantRows(rows[0].id)).toHaveLength(1);
    });

    await test.step('two concurrent first posts by one guest on a staff-opened thread give two 201, one guest participant, two messages', async () => {
      const guest = await createStorefrontCart(hostname);
      cartIds.push(guest.cartId);
      const opened = await openThread(request, employeeToken, { cartId: guest.cartId });
      expect(opened.status, opened.text).toBe(201);
      const threadId = (opened.body.result as Json).threadId as string;

      const results = await Promise.all([
        buyerCall(hostname, 'POST', BUYER_MESSAGES_PATH, { cartToken: guest.token, body: { body: 'First question' } }),
        buyerCall(hostname, 'POST', BUYER_MESSAGES_PATH, { cartToken: guest.token, body: { body: 'Second question' } }),
      ]);
      expect(results.map((result) => result.status), results.map((result) => result.text).join(' | ')).toEqual([201, 201]);
      const participantIds = new Set(results.map((result) => (result.body.result as Json).participantId));
      expect(participantIds.size).toBe(1);
      const guests = await buyerParticipantRows(threadId);
      expect(guests).toEqual([{ id: [...participantIds][0], actor_id: null }]);
      const { messages } = await childRows(threadId);
      expect(messages.filter((message) => message.participant_id === guests[0].id)).toHaveLength(2);
    });
  } finally {
    await deleteConversationRows({ cartIds });
    await deleteSettingsFixtures([store?.storeId]);
    for (const cartId of [...cartIds].reverse()) await deleteCartRowIfExists(cartId);
    await cleanupCartStorefrontFixture(request, adminToken, store);
  }
});
