import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

const galleryPath = '/backend/design-system'

test.describe('TC-DS-12224 localized gallery examples', () => {
  test.use({ locale: 'pl-PL' })

  test.beforeEach(async ({ page }) => {
    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
  })

  test('localizes the comment audience, sample messages, error and reply draft', async ({ page }, testInfo) => {
    await page.goto(`${galleryPath}?family=blocks&entry=comment-thread&variant=interactive`)
    await expect(page.getByRole('heading', { name: 'CommentThread', level: 1 })).toBeVisible()

    const example = page.locator('#gallery-variant-comment-thread-interactive')
    await expect(example.getByText('Klient zobaczy tę odpowiedź w portalu', { exact: true }).first()).toBeVisible()
    await expect(example.getByText('Pompa przestała działać po trzech tygodniach. Zdjęcia dołączono do reklamacji.')).toBeVisible()
    await example.getByRole('button', { name: /Odpowiedz klientowi/ }).click()
    await page.getByRole('option', { name: /Notatka wewnętrzna/ }).click()
    await expect(example.getByRole('button', { name: /Notatka wewnętrzna/ })).toBeVisible()

    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await example.screenshot({ path: testInfo.outputPath('comment-thread-pl.png') })
    }

    const error = page.locator('#gallery-variant-comment-thread-error')
    await expect(error.getByText('Nie udało się wczytać komentarzy. Sprawdź połączenie i spróbuj ponownie.')).toBeVisible()
    const extras = page.locator('#gallery-variant-comment-thread-composer-extras')
    await extras.getByRole('button', { name: 'Przygotuj odpowiedź' }).click()
    await expect(extras.getByRole('textbox')).toHaveValue(/^Dziękujemy za cierpliwość/)
  })

  const examples = [
    { entry: 'bulk-action-bar', variant: 'default', copy: 'Przypisz opiekuna' },
    { entry: 'entity-header', variant: 'default', copy: 'Aktywny' },
    { entry: 'key-value', variant: 'read-only', copy: 'E-mail' },
    { entry: 'decision-panel', variant: 'spend-request', copy: 'Dostawca' },
    { entry: 'kanban', variant: 'default', copy: 'Potencjalny klient' },
    { entry: 'stage-path', variant: 'interactive', copy: 'Oznacz jako wygraną' },
    { entry: 'stat-strip', variant: 'captions', copy: 'Ostatnie 30 dni' },
    { entry: 'section', variant: 'default', copy: 'Szczegóły firmy' },
    { entry: 'list-toolbar', variant: 'full', copy: 'Moje szanse' },
    { entry: 'wizard', variant: 'first-step', copy: 'Nazwa produktu' },
    { entry: 'form-save-bar', variant: 'interactive', copy: 'Nazwa firmy' },
    { entry: 'timeline', variant: 'default', copy: 'Klient poprosił o zaktualizowaną ofertę z cenami ilościowymi.' },
    { entry: 'record-list', variant: 'child-records', copy: 'Historia zatrudnienia' },
  ]

  for (const { entry, variant, copy } of examples) {
    test(`localizes the ${entry} sample`, async ({ page }, testInfo) => {
      await page.goto(`${galleryPath}?family=blocks&entry=${entry}&variant=${variant}`)
      const example = page.locator(`#gallery-variant-${entry}-${variant}`)
      await expect(example.getByText(copy, { exact: true }).first()).toBeVisible()
      if (entry === 'timeline') {
        await expect(example.getByText('Negocjacje', { exact: true })).toBeVisible()
        await expect(example.getByText('Zatwierdzone', { exact: true })).toBeVisible()
        await expect(example.getByText('Niedostarczony', { exact: true })).toBeVisible()
      }
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await example.screenshot({ path: testInfo.outputPath(`${entry}-pl.png`) })
      }
    })
  }

  test('localizes the settings sender without translating user edits', async ({ page }, testInfo) => {
    await page.goto(`${galleryPath}?family=blocks&entry=section&variant=settings-split`)
    const example = page.locator('#gallery-variant-section-settings-split')
    const sender = example.getByRole('textbox')
    await expect(sender).toHaveValue('Zamówienia Harbour Line')
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await example.screenshot({ path: testInfo.outputPath('section-settings-pl.png') })
    }
    await sender.fill('Harbour Line orders')
    await expect(sender).toHaveValue('Harbour Line orders')
  })

  test('uses localized priority labels on task cards', async ({ page }, testInfo) => {
    await page.goto(`${galleryPath}?family=blocks&entry=kanban&variant=reorderable`)
    const example = page.locator('#gallery-variant-kanban-reorderable')
    await expect(example.getByText('Wysoki', { exact: true }).first()).toBeVisible()
    await expect(example.getByText('Niski', { exact: true }).first()).toBeVisible()
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await example.screenshot({ path: testInfo.outputPath('kanban-task-priority-pl.png') })
    }
  })

  test('localizes all screen cards and keeps the selected screen title', async ({ page }, testInfo) => {
    await page.goto(`${galleryPath}?family=screens`)
    for (const title of ['Lista rekordów', 'Szczegóły rekordu', 'Formularz rekordu', 'Tablica sprzedaży', 'Kreator konfiguracji']) {
      const cardTitle = page.getByRole('heading', { name: title, exact: true, level: 3 })
      await expect(cardTitle).toBeVisible()
    }

    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('screen-cards-pl.png') })
    }

    await page.getByRole('heading', { name: 'Lista rekordów', level: 3 }).getByRole('link').click()
    await expect(page.getByRole('heading', { name: 'Lista rekordów', level: 1 })).toBeVisible()
  })
})
