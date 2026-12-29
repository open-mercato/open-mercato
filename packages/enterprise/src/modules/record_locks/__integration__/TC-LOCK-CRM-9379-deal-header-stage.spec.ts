import { expect, test, type APIRequestContext, type Locator, type Page, type Request, type Route } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import {
  createDealFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures';
import { CONFLICT_DIALOG_TESTID } from '@open-mercato/core/modules/core/__integration__/helpers/optimisticLockUi';
import {
  buildScopeCookieFromToken,
  cleanupDeal,
  getDealTitle,
  getRecordLockSettings,
  saveRecordLockSettings,
  updateDeal,
  type RecordLockSettings,
} from './helpers/recordLocks';

/**
 * TC-LOCK-CRM-9379: a deal's own header stage change must not make the next
 * "Deal details" save look like another user's edit (#9379).
 *
 * The stage button saves through the page's guarded mutation, the details form
 * through CrudForm. The record_locks widget keeps its action-log baseline per
 * form id, so both saves have to share one id: otherwise the form keeps the
 * baseline from before the stage change and its next save opens "Conflict
 * detected" although nobody else touched the deal.
 *
 * Sharing the id must not mix up the two operations when a real conflict
 * happens: "Keep my changes" after a conflicting header stage change has to
 * retry that stage change, not submit the details form that shares its id.
 *
 * Self-contained: creates its own pipeline, two stages and a deal via the API,
 * restores the lock settings and deletes everything in `finally`.
 */

type DealFixture = {
  pipelineId: string | null;
  firstStageId: string | null;
  secondStageId: string | null;
  dealId: string | null;
};

async function createDealWithTwoStages(
  request: APIRequestContext,
  adminToken: string,
  fixture: DealFixture,
  labels: { pipeline: string; firstStage: string; secondStage: string; title: string },
): Promise<void> {
  fixture.pipelineId = await createPipelineFixture(request, adminToken, { name: labels.pipeline });
  fixture.firstStageId = await createPipelineStageFixture(request, adminToken, {
    pipelineId: fixture.pipelineId,
    label: labels.firstStage,
    order: 1,
  });
  fixture.secondStageId = await createPipelineStageFixture(request, adminToken, {
    pipelineId: fixture.pipelineId,
    label: labels.secondStage,
    order: 2,
  });
  fixture.dealId = await createDealFixture(request, adminToken, {
    title: labels.title,
    pipelineId: fixture.pipelineId,
    pipelineStageId: fixture.firstStageId,
  });
}

async function cleanupDealWithStages(request: APIRequestContext, adminToken: string, fixture: DealFixture): Promise<void> {
  await cleanupDeal(request, adminToken, fixture.dealId);
  await deleteEntityIfExists(request, adminToken, '/api/customers/pipeline-stages', fixture.firstStageId);
  await deleteEntityIfExists(request, adminToken, '/api/customers/pipeline-stages', fixture.secondStageId);
  await deleteEntityIfExists(request, adminToken, '/api/customers/pipelines', fixture.pipelineId);
}

async function openDealWithDetailsPanel(
  page: Page,
  dealId: string,
  firstStageLabel: string,
  title: string,
  locale: 'en' | 'pl' = 'en',
): Promise<{ stageList: Locator; titleInput: Locator }> {
  await login(page, 'admin');
  await page.context().addCookies([{ name: 'locale', value: locale, url: new URL(page.url()).origin }]);
  await page.goto(`/backend/customers/deals/${dealId}`, { waitUntil: 'domcontentloaded' });

  const stageList = page.getByRole('list', { name: locale === 'pl' ? /^Postęp pipeline/ : /^Pipeline progress/ });
  await expect(stageList.locator('[aria-current="step"]')).toHaveText(firstStageLabel);

  // The details form sits in a collapsed side panel. Open it BEFORE the stage
  // change, so the form's lock widget takes its baseline from the older log.
  const formLockAcquired = page
    .waitForResponse(
      (response) => response.url().includes('/api/record_locks/acquire') && response.ok(),
      { timeout: 20_000 },
    )
    .catch(() => null);
  await page.getByRole('button', { name: locale === 'pl' ? 'Rozwiń panel formularza' : 'Expand form panel' }).click();
  const titleInput = page.locator('[data-crud-field-id="title"] input').first();
  await expect(titleInput).toHaveValue(title, { timeout: 60_000 });
  await formLockAcquired;

  return { stageList, titleInput };
}

test.describe('TC-LOCK-CRM-9379: deal header stage change then details save', () => {
  test.describe.configure({ timeout: 180_000 });

  test('saving the details form after an own header stage change raises no conflict', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = Date.now();
    const firstStageLabel = `QA 9379 First ${stamp}`;
    const secondStageLabel = `QA 9379 Second ${stamp}`;
    const originalTitle = `QA TC-LOCK-CRM-9379 ${stamp}`;
    const savedTitle = `${originalTitle} saved`;

    let previousSettings: RecordLockSettings | null = null;
    const fixture: DealFixture = { pipelineId: null, firstStageId: null, secondStageId: null, dealId: null };

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken);
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['customers.deal'],
      });

      await createDealWithTwoStages(request, adminToken, fixture, {
        pipeline: `QA 9379 Pipeline ${stamp}`,
        firstStage: firstStageLabel,
        secondStage: secondStageLabel,
        title: originalTitle,
      });

      const { stageList, titleInput } = await openDealWithDetailsPanel(
        page,
        fixture.dealId as string,
        firstStageLabel,
        originalTitle,
      );

      await stageList.getByRole('button', { name: secondStageLabel, exact: true }).click();
      await expect(page.getByText('Deal stage updated.').first()).toBeVisible({ timeout: 30_000 });
      await expect(stageList.locator('[aria-current="step"]')).toHaveText(secondStageLabel);

      await titleInput.fill(savedTitle);
      await expect(titleInput).toHaveValue(savedTitle);

      const lockValidation = page.waitForResponse(
        (response) => response.url().includes('/api/record_locks/validate'),
        { timeout: 30_000 },
      );
      await page.getByRole('button', { name: 'Save', exact: true }).click();

      const validation = await lockValidation;
      const validationBody = (await validation.json().catch(() => null)) as { ok?: boolean; code?: string } | null;
      expect(
        validationBody?.ok,
        `record lock validation refused the save: ${validation.status()} ${validationBody?.code ?? ''}`,
      ).toBe(true);

      await expect(page.getByText('Deal updated.').first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(CONFLICT_DIALOG_TESTID)).toHaveCount(0);
      await expect
        .poll(async () => getDealTitle(request, adminToken, fixture.dealId as string), { timeout: 15_000 })
        .toBe(savedTitle);
    } finally {
      await cleanupDealWithStages(request, adminToken, fixture);
      if (previousSettings) {
        await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => {});
      }
    }
  });

  for (const locale of ['en', 'pl'] as const) {
    test(`validation outages preserve the draft and allow retry (${locale})`, async ({ page, request }) => {
      const superadminToken = await getAuthToken(request, 'superadmin');
      const adminToken = await getAuthToken(request, 'admin');
      const previousSettings = await getRecordLockSettings(request, superadminToken);
      const fixture: DealFixture = { pipelineId: null, firstStageId: null, secondStageId: null, dealId: null };
      const title = `QA lock validation outage ${locale} ${Date.now()}`;
      const draft = `${title} edited`;
      const firstStage = `${title} first stage`;
      const message = locale === 'pl'
        ? 'Weryfikacja blokady jest chwilowo niedostępna. Spróbuj zapisać ponownie za chwilę.'
        : 'Lock validation is temporarily unavailable. Try saving again in a moment.';
      const validationPath = '**/api/record_locks/validate';
      const isDealWrite = (outgoing: Request) =>
        outgoing.method() === 'PUT' && new URL(outgoing.url()).pathname === '/api/customers/deals';
      let writes = 0;
      page.on('request', (outgoing) => {
        if (isDealWrite(outgoing)) writes += 1;
      });

      try {
        await saveRecordLockSettings(request, superadminToken, {
          ...previousSettings,
          enabled: true,
          strategy: 'optimistic',
          enabledResources: ['customers.deal'],
        });
        await createDealWithTwoStages(request, adminToken, fixture, {
          pipeline: `${title} pipeline`, firstStage, secondStage: `${title} second stage`, title,
        });
        const dealId = fixture.dealId as string;
        const { titleInput } = await openDealWithDetailsPanel(page, dealId, firstStage, title, locale);
        await page.getByRole('button', { name: locale === 'pl' ? 'Zwiń panel formularza' : 'Collapse form panel' }).click();
        await page.getByRole('button', { name: locale === 'pl' ? 'Rozwiń panel formularza' : 'Expand form panel' }).click();
        await titleInput.fill(draft);
        const save = page.getByRole('button', { name: locale === 'pl' ? 'Zapisz' : 'Save', exact: true });
        const saveError = page.locator('[data-crud-form-error]').getByText(message, { exact: true });

        for (const status of [500, 503, null]) {
          await page.route(validationPath, (route) => {
            if (status === null) return route.abort('failed');
            if (status === 503) return route.fulfill({ status });
            return route.fulfill({ status, json: { error: 'Unavailable' } });
          });
          const isValidation = (outgoing: Request) =>
            new URL(outgoing.url()).pathname === '/api/record_locks/validate';
          const failure = status === null
            ? page.waitForEvent('requestfailed', isValidation)
            : page.waitForEvent('requestfinished', isValidation);
          await save.click();
          await failure;
          await expect(saveError).toBeVisible();
          await expect(page.getByTestId(CONFLICT_DIALOG_TESTID)).toHaveCount(0);
          await expect(titleInput).toHaveValue(draft);
          expect(writes).toBe(0);
          expect(await getDealTitle(request, adminToken, dealId)).toBe(title);
          await page.unroute(validationPath);
        }

        const saved = page.waitForResponse((response) => isDealWrite(response.request()));
        await save.click();
        expect((await saved).ok()).toBe(true);
        expect(writes).toBe(1);
        await expect(saveError).toBeHidden();
        await expect.poll(() => getDealTitle(request, adminToken, dealId)).toBe(draft);
      } finally {
        await cleanupDealWithStages(request, adminToken, fixture);
        await saveRecordLockSettings(request, superadminToken, previousSettings);
      }
    });
  }

  test('Keep my changes after a conflicting header stage change retries the stage change', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const superadminScopeCookie = buildScopeCookieFromToken(superadminToken);
    const superadminScopeHeaders = superadminScopeCookie ? { cookie: superadminScopeCookie } : undefined;
    const stamp = Date.now();
    const firstStageLabel = `QA 9379 KM First ${stamp}`;
    const secondStageLabel = `QA 9379 KM Second ${stamp}`;
    const originalTitle = `QA TC-LOCK-CRM-9379 KM ${stamp}`;
    const incomingTitle = `${originalTitle} incoming`;

    let previousSettings: RecordLockSettings | null = null;
    const fixture: DealFixture = { pipelineId: null, firstStageId: null, secondStageId: null, dealId: null };

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken);
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['customers.deal'],
        allowIncomingOverride: true,
        heartbeatSeconds: 5,
      });

      await createDealWithTwoStages(request, adminToken, fixture, {
        pipeline: `QA 9379 KM Pipeline ${stamp}`,
        firstStage: firstStageLabel,
        secondStage: secondStageLabel,
        title: originalTitle,
      });
      const dealId = fixture.dealId as string;

      const { stageList } = await openDealWithDetailsPanel(page, dealId, firstStageLabel, originalTitle);

      // The first acquire can belong to the header. Wait for the active widget
      // to apply this deal's lock and baseline before starting validation.
      const heartbeat = await page.waitForResponse((response) => {
        if (new URL(response.url()).pathname !== '/api/record_locks/heartbeat') return false;
        const sent = response.request();
        if (sent.method() !== 'POST') return false;
        const resource = sent.postDataJSON();
        return resource?.resourceKind === 'customers.deal' && resource.resourceId === dealId;
      });
      expect(heartbeat.ok()).toBe(true);
      expect(await heartbeat.json()).toMatchObject({ ok: true, expiresAt: expect.any(String) });

      const validatingStage = Promise.withResolvers<Route>();
      await page.route('**/api/record_locks/validate', (route) => validatingStage.resolve(route), { times: 1 });
      await stageList.getByRole('button', { name: secondStageLabel, exact: true }).click();
      const validation = await validatingStage.promise;
      try {
        expect(validation.request().postDataJSON()).toMatchObject({
          resourceKind: 'customers.deal',
          resourceId: dealId,
          baseLogId: expect.any(String),
          mutationPayload: { pipelineStageId: fixture.secondStageId },
        });
        const incomingUpdate = await updateDeal(request, superadminToken, dealId, incomingTitle, undefined, superadminScopeHeaders);
        expect(incomingUpdate.status, 'another user saves after the stage action captures its baseline').toBe(200);
      } finally {
        await validation.continue();
      }

      const conflictDialog = page.getByTestId(CONFLICT_DIALOG_TESTID);
      await expect(conflictDialog).toBeVisible({ timeout: 30_000 });

      const dealWrites: Array<Record<string, unknown>> = [];
      page.on('request', (sent) => {
        if (sent.method() !== 'PUT' || !new URL(sent.url()).pathname.endsWith('/api/customers/deals')) return;
        dealWrites.push((sent.postDataJSON() ?? {}) as Record<string, unknown>);
      });

      await conflictDialog.getByRole('button', { name: 'Keep my changes', exact: true }).click();

      await expect
        .poll(() => dealWrites.length, { timeout: 30_000, message: 'Keep my changes sends a deal write' })
        .toBeGreaterThan(0);
      expect(dealWrites[0], 'Keep my changes retries the selected header stage change').toMatchObject({
        id: dealId,
        pipelineStageId: fixture.secondStageId,
      });
      expect(
        dealWrites.filter((body) => 'title' in body),
        'the details form sharing the lock id is not submitted',
      ).toHaveLength(0);
      await expect(stageList.locator('[aria-current="step"]')).toHaveText(secondStageLabel);
      await expect
        .poll(async () => getDealTitle(request, adminToken, dealId), { timeout: 15_000 })
        .toBe(incomingTitle);
    } finally {
      await cleanupDealWithStages(request, adminToken, fixture);
      if (previousSettings) {
        await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => {});
      }
    }
  });
});
