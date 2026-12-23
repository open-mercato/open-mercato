import { expect, test, type APIRequestContext } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture, deleteEntityIfExists, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createStaffTeamMemberFixture, deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures';

export const integrationMeta = {
  dependsOnModules: ['catalog', 'customers', 'staff', 'currencies'],
};

async function createServiceFixture(request: APIRequestContext, token: string, title: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/catalog/services', {
    token,
    data: {
      title,
      sku: `SVC-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      isActive: true,
    },
  });
  expect(response.status(), 'Create service fixture should succeed').toBeLessThan(300);
  const body = (await response.json()) as { id?: string; result?: { id?: string } };
  const id = body.id ?? body.result?.id;
  expect(typeof id).toBe('string');
  return id as string;
}

test('TC-UI-007 (UI-01): CrudForm keeps edits typed during an in-flight save and persists them on a deliberate second save', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin');
  const stamp = `UI01-${Date.now()}`;
  const originalTitle = `${stamp} Original`;
  const firstEdit = `${stamp} First`;
  const secondEdit = `${stamp} Second`;
  const serviceId = await createServiceFixture(request, token, originalTitle);

  try {
    await login(page, 'admin');
    await page.goto(`/backend/catalog/services/${serviceId}/edit`);

    const titleInput = page.locator('[data-crud-field-id="title"] input').first();
    await expect(titleInput).toHaveValue(originalTitle);

    let releaseFirstPut: () => void = () => {};
    const firstPutHeld = new Promise<void>((resolve) => {
      releaseFirstPut = resolve;
    });
    let putCount = 0;

    await page.route('**/api/catalog/services*', async (route) => {
      if (route.request().method() === 'PUT') {
        putCount += 1;
        if (putCount === 1) {
          await firstPutHeld;
        }
      }
      await route.continue();
    });

    await titleInput.fill(firstEdit);
    await page.getByRole('button', { name: /^save$/i }).first().click();

    await expect.poll(() => putCount).toBe(1);

    // Edit while the first PUT is still in flight
    await titleInput.fill(secondEdit);
    await expect(titleInput).toHaveValue(secondEdit);

    // Release the first PUT — page must NOT redirect away while secondEdit is unsaved
    releaseFirstPut();
    await page.waitForTimeout(400);
    expect(page.url()).toContain(`/backend/catalog/services/${serviceId}/edit`);
    await expect(titleInput).toHaveValue(secondEdit);

    // Deliberate second save persists secondEdit and redirects
    await page.getByRole('button', { name: /^save$/i }).first().click();
    await expect.poll(() => putCount).toBe(2);
    await expect.poll(() => page.url()).not.toContain(`/backend/catalog/services/${serviceId}/edit`);

    // Reopen and verify secondEdit survived
    await page.goto(`/backend/catalog/services/${serviceId}/edit`);
    await expect(titleInput).toHaveValue(secondEdit);
  } finally {
    await deleteEntityIfExists(request, token, '/api/catalog/services', serviceId);
  }
});

test('TC-UI-007 (UI-02): Staff team member page guards dirty Details drafts on mouse and keyboard tab switches', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin');
  const originalName = `UI02 Member ${Date.now()}`;
  const draftName = `${originalName} Draft`;
  const memberId = await createStaffTeamMemberFixture(request, token, { displayName: originalName });

  try {
    await login(page, 'admin');
    await page.goto(`/backend/staff/team-members/${memberId}`);

    const displayNameInput = page.locator('[data-crud-field-id="displayName"] input').first();
    await expect(displayNameInput).toHaveValue(originalName);

    // Clean switch to Availability succeeds immediately with no confirmation dialog
    await page.getByRole('tab', { name: 'Availability' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await page.getByRole('tab', { name: 'Details' }).click();
    await expect(displayNameInput).toHaveValue(originalName);

    // Edit Details, try switching via mouse -> Cancel preserves draft
    await displayNameInput.fill(draftName);
    await page.getByRole('tab', { name: 'Availability' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /keep editing/i }).click();
    await expect(dialog).toHaveCount(0);
    await expect(displayNameInput).toHaveValue(draftName);

    // Try switching via keyboard ArrowRight -> Cancel preserves draft
    const detailsTab = page.getByRole('tab', { name: 'Details' });
    await detailsTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /keep editing/i }).click();
    await expect(displayNameInput).toHaveValue(draftName);

    // Explicit Discard switches to Job history, and returning to Details restores original
    await page.getByRole('tab', { name: 'Job history' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /discard changes/i }).click();
    await expect(dialog).toHaveCount(0);

    await page.getByRole('tab', { name: 'Details' }).click();
    await expect(displayNameInput).toHaveValue(originalName);
  } finally {
    await deleteStaffEntityIfExists(request, token, '/api/staff/team-members', memberId);
  }
});

for (const collection of ['people', 'companies'] as const) {
  test(`TC-UI-007 (UI-13 & UI-14 / #11096): CRM ${collection} restores page+sort from URL and only exposes server-supported sort headers`, async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin');
    const stamp = `UI14-${collection}-${Date.now()}`;
    const path = `/backend/customers/${collection}`;
    const apiPath = `/api/customers/${collection}`;
    const ids: string[] = [];

    try {
      const fixtures = await Promise.allSettled(Array.from({ length: 22 }, async (_, index) => {
        const suffix = String(index + 1).padStart(2, '0');
        const primaryEmail = `${stamp.toLowerCase()}-${suffix}@example.test`;
        if (collection === 'people') {
          return createPersonFixture(request, token, {
            firstName: stamp,
            lastName: `Person ${suffix}`,
            displayName: `${stamp} Person ${suffix}`,
            primaryEmail,
          });
        }
        const response = await apiRequest(request, 'POST', apiPath, {
          token,
          data: { displayName: `${stamp} Company ${suffix}`, primaryEmail },
        });
        expect(response.ok(), 'Create company fixture should succeed').toBeTruthy();
        const body = await readJsonSafe<{ id?: string; entityId?: string; companyId?: string }>(response);
        return expectId(body?.id ?? body?.entityId ?? body?.companyId, 'Company fixture should have an id');
      }));
      for (const fixture of fixtures) {
        if (fixture.status === 'fulfilled') ids.push(fixture.value);
      }
      const failure = fixtures.find((fixture) => fixture.status === 'rejected');
      if (failure) throw failure.reason;

      await login(page, 'admin');
      const [listRequest] = await Promise.all([
        page.waitForRequest((req) => {
          const url = new URL(req.url());
          return url.pathname === apiPath && url.search.length > 0;
        }),
        page.goto(`${path}?search=${encodeURIComponent(stamp)}&page=2&sortField=primaryEmail&sortDir=desc`),
      ]);
      const firstRequest = new URL(listRequest.url()).searchParams;
      expect(firstRequest.get('page'), `${collection} first request page`).toBe('2');
      expect(firstRequest.get('sortField'), `${collection} first request sortField`).toBe('primaryEmail');
      expect(firstRequest.get('sortDir'), `${collection} first request sortDir`).toBe('desc');
      expect(firstRequest.get('search'), `${collection} first request search`).toBe(stamp);

      const emailHeader = page.getByRole('columnheader', { name: /email/i }).first();
      await expect(emailHeader).toHaveAttribute('aria-sort', 'descending');
      expect(new URL(page.url()).searchParams.get('page')).toBe('2');
      expect(new URL(page.url()).searchParams.get('sortField')).toBe('primaryEmail');
      expect(new URL(page.url()).searchParams.get('sortDir')).toBe('desc');

      // UI-13: unsupported visible column header must not expose a sort button or aria-sort
      if (collection === 'companies') {
        const unsupportedCol = page.getByRole('columnheader', { name: 'VAT ID' }).first();
        await expect(unsupportedCol).toBeVisible();
        await expect(unsupportedCol.getByRole('button')).toHaveCount(0);
        await expect(unsupportedCol).not.toHaveAttribute('aria-sort');
      }

      // #12621: out-of-range page clamps to the last valid page (page 2 for 22 items)
      await page.goto(`${path}?search=${encodeURIComponent(stamp)}&page=999`);
      await expect.poll(() => new URL(page.url()).searchParams.get('page')).toBe('2');
      await expect(page.locator('tbody tr').first()).toBeVisible();
      await expect(page.getByText(/21\s+(?:to|do)\s+22/i)).toBeVisible();
    } finally {
      const cleanupBatchSize = 5;
      for (let start = 0; start < ids.length; start += cleanupBatchSize) {
        const batch = ids.slice(start, start + cleanupBatchSize);
        await Promise.all(batch.map((id) => collection === 'people'
          ? deletePersonIfExists(request, token, id)
          : deleteEntityIfExists(request, token, apiPath, id)));
      }
    }
  });
}

test('TC-UI-007 (#12618): Staff team member Details keeps edits typed during a slow save and persists them on second save', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin');
  const stamp = `UI02-12618-${Date.now()}`;
  const originalName = `${stamp} Original`;
  const firstEdit = `${stamp} First`;
  const secondEdit = `${stamp} Second`;
  const memberId = await createStaffTeamMemberFixture(request, token, { displayName: originalName });

  try {
    await login(page, 'admin');
    await page.goto(`/backend/staff/team-members/${memberId}`);

    const displayNameInput = page.locator('[data-crud-field-id="displayName"] input').first();
    await expect(displayNameInput).toHaveValue(originalName);

    let releaseFirstPut: () => void = () => {};
    const firstPutHeld = new Promise<void>((resolve) => {
      releaseFirstPut = resolve;
    });
    let putCount = 0;

    await page.route('**/api/staff/team-members*', async (route) => {
      if (route.request().method() === 'PUT') {
        putCount += 1;
        if (putCount === 1) {
          await firstPutHeld;
        }
      }
      await route.continue();
    });

    await displayNameInput.fill(firstEdit);
    await page.getByRole('button', { name: /^save$/i }).first().click();
    await expect.poll(() => putCount).toBe(1);

    // Edit while the first PUT is in flight
    await displayNameInput.fill(secondEdit);
    await expect(displayNameInput).toHaveValue(secondEdit);

    // Release first PUT — must stay on the team member Details page with secondEdit intact
    releaseFirstPut();
    await page.waitForTimeout(400);
    expect(page.url()).toContain(`/backend/staff/team-members/${memberId}`);
    await expect(displayNameInput).toHaveValue(secondEdit);

    // Second save persists secondEdit and redirects cleanly to the team members list
    await page.getByRole('button', { name: /^save$/i }).first().click();
    await expect.poll(() => putCount).toBe(2);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/backend/staff/team-members');

    // Reopen and verify secondEdit persisted
    await page.goto(`/backend/staff/team-members/${memberId}`);
    await expect(displayNameInput).toHaveValue(secondEdit);
  } finally {
    await deleteStaffEntityIfExists(request, token, '/api/staff/team-members', memberId);
  }
});

test('TC-UI-007 (#12622): Currencies "Show only base currency" = No sends isBase=false and hides the base currency', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin');
  const listRes = await apiRequest(request, 'GET', '/api/currencies/currencies?page=1&pageSize=50', { token });
  expect(listRes.ok()).toBe(true);
  const listBody = (await listRes.json()) as { items?: Array<{ code?: string; isBase?: boolean }> };
  const baseCurrency = listBody.items?.find((item) => item.isBase === true);
  test.skip(!baseCurrency?.code, 'Requires a seeded base currency to verify isBase=false filtering');

  await login(page, 'admin');
  const requests: URLSearchParams[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/currencies/currencies?')) {
      requests.push(new URL(req.url()).searchParams);
    }
  });

  await page.goto('/backend/currencies');
  await expect(page.locator('tbody tr').first()).toBeVisible();

  await page.getByRole('button', { name: /filters/i }).first().click();
  const baseFilterTrigger = page.getByText(/show base currency only/i).locator('..').getByRole('combobox').first();
  await baseFilterTrigger.click();
  await page.getByRole('option', { name: /^no$/i }).click();
  await page.getByRole('button', { name: /^apply$/i }).first().click();

  await expect.poll(() => requests.some((params) => params.get('isBase') === 'false')).toBe(true);
  await expect(page.locator('tbody').getByText(baseCurrency!.code!, { exact: true })).toHaveCount(0);
});
