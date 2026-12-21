import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';

export const integrationMeta = { dependsOnModules: ['catalog'] };

const guidance = {
  en: 'Add the teams, roles, people, or resources needed to deliver this service. Set a share of the work or a fixed number of hours for each.',
  pl: 'Dodaj zespoły, role, osoby lub zasoby potrzebne do wykonania usługi. Dla każdej pozycji określ udział w pracy lub stałą liczbę godzin.',
};

for (const [locale, text] of Object.entries(guidance)) {
  test(`TC-CAT-11222: explains work requirements in ${locale}`, async ({ page, context }, testInfo) => {
    await login(page, 'admin');
    await context.addCookies([{ name: 'locale', value: locale, url: new URL(page.url()).origin }]);
    await page.goto('/backend/catalog/services/create');

    const help = page.getByText(text, { exact: true });
    await expect(help).toBeVisible();

    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await help.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`work-requirements-${locale}.png`) });
    }
  });
}
