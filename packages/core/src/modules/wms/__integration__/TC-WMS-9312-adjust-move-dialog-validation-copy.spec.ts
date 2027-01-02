import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page, type Request } from '@playwright/test'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteGeneralEntityIfExists, getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import enTranslations from '../i18n/en.json' with { type: 'json' }
import plTranslations from '../i18n/pl.json' with { type: 'json' }
import { createCrudFixture, fetchBalancesAtLocation, postAction, toNumber } from './helpers/wmsFixtures'
import { fillCombobox, waitForInventoryMutationScope, WMS_INVENTORY_MUTATION_FEATURES } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type Dictionary = Record<string, string>

const DICTIONARIES: Record<'en' | 'pl', Dictionary> = { en: enTranslations, pl: plTranslations }

const VARIANTS = [
  { locale: 'en', viewport: { width: 1280, height: 720 } },
  { locale: 'pl', viewport: { width: 1280, height: 720 } },
  { locale: 'pl', viewport: { width: 390, height: 844 } },
] as const

const RAW_ZOD_COPY = /Invalid UUID|Invalid option/i

function msg(dictionary: Dictionary, key: string): string {
  const value = dictionary[key]
  expect(value, `missing translation ${key}`).toBeTruthy()
  return value
}

async function expectAlerts(dialog: Locator, expected: string[]) {
  await expect(dialog.getByRole('alert')).toHaveText(expected)
  await expect(dialog).not.toContainText(RAW_ZOD_COPY)
}

async function acknowledgeEnterpriseGdprNotice(page: Page) {
  await page.context().addCookies([
    { name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE, value: '1', url: process.env.BASE_URL || 'http://localhost:3000', sameSite: 'Lax' },
  ])
}

async function openDialog(page: Page, dictionary: Dictionary, buttonKey: string, titleKey: string) {
  await page.getByRole('button', { name: msg(dictionary, buttonKey), exact: true }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: msg(dictionary, titleKey) }).first()
  await expect(dialog).toBeVisible()
  return dialog
}

async function selectReason(page: Page, dialog: Locator, placeholder: string, option: string) {
  await dialog.getByRole('combobox').filter({ hasText: placeholder }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}

test.describe('TC-WMS-9312: Adjust and move dialog validation copy', () => {
  test('shows localized required-field alerts, posts nothing until valid, then reconciles one adjust and one move', async ({
    page,
    request,
  }) => {
    test.slow()

    const actor = await createMinimalRoleUser(request, {
      label: 'wms-dialog-copy',
      features: [...WMS_INVENTORY_MUTATION_FEATURES, 'catalog.products.view', 'catalog.products.manage', 'catalog.variants.manage'],
    })
    const scope = getTokenScope(actor.token)
    const suffix = randomUUID().slice(0, 8)
    const warehouseName = `TC-WMS-9312 Warehouse ${suffix}`
    const variantSku = `TC9312-V-${suffix}`
    const fromCode = `A-${suffix}`
    const toCode = `B-${suffix}`
    const seedQty = 10
    const adjustDelta = 3
    const moveQty = 2

    let productId: string | null = null
    let warehouseId: string | null = null
    let fromLocationId: string | null = null
    let toLocationId: string | null = null
    let profileId: string | null = null
    let variantId: string | null = null

    const mutations: Request[] = []
    page.on('request', (outgoing) => {
      if (outgoing.method() === 'POST' && /\/api\/wms\/inventory\/(adjust|move)$/.test(new URL(outgoing.url()).pathname)) {
        mutations.push(outgoing)
      }
    })

    try {
      productId = await createProductFixture(request, actor.token, { title: `TC-WMS-9312 ${suffix}`, sku: `TC9312-P-${suffix}` })
      variantId = await createVariantFixture(request, actor.token, { productId, name: `TC-WMS-9312 Variant ${suffix}`, sku: variantSku })
      warehouseId = await createCrudFixture(request, actor.token, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: `TC9312W${suffix}`,
        isActive: true,
      })
      for (const code of [fromCode, toCode]) {
        const locationId = await createCrudFixture(request, actor.token, '/api/wms/locations', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          code,
          type: 'bin',
          isActive: true,
        })
        if (code === fromCode) fromLocationId = locationId
        else toLocationId = locationId
      }
      profileId = await createCrudFixture(request, actor.token, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })
      await postAction(request, actor.token, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId: fromLocationId,
        catalogVariantId: variantId,
        delta: seedQty,
        reason: 'TC-WMS-9312 seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      for (const { locale, viewport } of VARIANTS) {
        const dictionary = DICTIONARIES[locale]
        await test.step(`${locale} ${viewport.width}x${viewport.height}`, async () => {
          await page.setViewportSize(viewport)
          await actor.openSession(page, { locale })
          await acknowledgeEnterpriseGdprNotice(page)
          await page.goto('/backend/wms/inventory')
          await waitForInventoryMutationScope(page)

          const adjustDialog = await openDialog(page, dictionary, 'wms.backend.inventory.operations.adjust', 'wms.backend.inventory.adjust.dialog.title')
          const saveAdjustment = adjustDialog.getByRole('button', { name: msg(dictionary, 'wms.backend.inventory.adjust.dialog.submit') })
          await saveAdjustment.click()
          await expectAlerts(adjustDialog, [
            msg(dictionary, 'wms.backend.inventory.adjust.errors.variantRequired'),
            msg(dictionary, 'wms.backend.inventory.adjust.errors.warehouseRequired'),
            msg(dictionary, 'wms.backend.inventory.adjust.errors.locationRequired'),
            msg(dictionary, 'wms.backend.inventory.adjust.errors.reasonRequired'),
          ])
          await fillCombobox(page, msg(dictionary, 'wms.backend.inventory.adjust.form.variantPlaceholder'), variantSku, {
            suggestionsApiPath: '/api/wms/catalog-variant-labels',
          })
          await fillCombobox(page, msg(dictionary, 'wms.backend.inventory.adjust.form.warehousePlaceholder'), warehouseName, {
            suggestionsApiPath: '/api/wms/warehouses',
            waitForEnabledPlaceholder: msg(dictionary, 'wms.backend.inventory.adjust.form.locationPlaceholder'),
          })
          await fillCombobox(page, msg(dictionary, 'wms.backend.inventory.adjust.form.locationPlaceholder'), fromCode, {
            suggestionsApiPath: '/api/wms/locations',
          })
          await expect(adjustDialog.getByPlaceholder(msg(dictionary, 'wms.backend.inventory.adjust.form.warehousePlaceholder'))).toHaveValue(warehouseName)
          await expect(adjustDialog.getByPlaceholder(msg(dictionary, 'wms.backend.inventory.adjust.form.locationPlaceholder'))).toHaveValue(fromCode)
          await saveAdjustment.click()
          await expectAlerts(adjustDialog, [msg(dictionary, 'wms.backend.inventory.adjust.errors.reasonRequired')])
          await page.keyboard.press('Escape')
          await expect(adjustDialog).toHaveCount(0)

          const moveDialog = await openDialog(page, dictionary, 'wms.backend.inventory.operations.move', 'wms.backend.inventory.move.dialog.title')
          const moveStock = moveDialog.getByTestId('wms-inventory-move-submit')
          await moveStock.click()
          await expectAlerts(moveDialog, [
            msg(dictionary, 'wms.backend.inventory.move.errors.variantRequired'),
            msg(dictionary, 'wms.backend.inventory.move.errors.warehouseRequired'),
            msg(dictionary, 'wms.backend.inventory.move.errors.fromLocationRequired'),
            msg(dictionary, 'wms.backend.inventory.move.errors.toLocationRequired'),
            msg(dictionary, 'wms.backend.inventory.move.errors.reasonRequired'),
          ])
          await fillCombobox(page, msg(dictionary, 'wms.backend.inventory.move.form.variantPlaceholder'), variantSku, {
            suggestionsApiPath: '/api/wms/catalog-variant-labels',
          })
          await fillCombobox(page, msg(dictionary, 'wms.backend.inventory.move.form.warehousePlaceholder'), warehouseName, {
            suggestionsApiPath: '/api/wms/warehouses',
            waitForEnabledPlaceholder: msg(dictionary, 'wms.backend.inventory.move.form.fromLocationPlaceholder'),
          })
          await fillCombobox(page, msg(dictionary, 'wms.backend.inventory.move.form.fromLocationPlaceholder'), fromCode, {
            suggestionsApiPath: '/api/wms/locations',
          })
          await fillCombobox(page, msg(dictionary, 'wms.backend.inventory.move.form.toLocationPlaceholder'), toCode, {
            suggestionsApiPath: '/api/wms/locations',
          })
          await expect(moveDialog.getByPlaceholder(msg(dictionary, 'wms.backend.inventory.move.form.fromLocationPlaceholder'))).toHaveValue(fromCode)
          await expect(moveDialog.getByPlaceholder(msg(dictionary, 'wms.backend.inventory.move.form.toLocationPlaceholder'))).toHaveValue(toCode)
          await moveStock.click()
          await expectAlerts(moveDialog, [msg(dictionary, 'wms.backend.inventory.move.errors.reasonRequired')])
          await page.keyboard.press('Escape')
          await expect(moveDialog).toHaveCount(0)

          expect(mutations).toHaveLength(0)
        })
      }

      const mobile = VARIANTS[VARIANTS.length - 1]
      const dictionary = DICTIONARIES[mobile.locale]
      const text = (key: string) => msg(dictionary, key)
      expect(page.viewportSize()).toEqual(mobile.viewport)

      const adjustDialog = await openDialog(page, dictionary, 'wms.backend.inventory.operations.adjust', 'wms.backend.inventory.adjust.dialog.title')
      await fillCombobox(page, text('wms.backend.inventory.adjust.form.variantPlaceholder'), variantSku, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      await fillCombobox(page, text('wms.backend.inventory.adjust.form.warehousePlaceholder'), warehouseName, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: text('wms.backend.inventory.adjust.form.locationPlaceholder'),
      })
      await fillCombobox(page, text('wms.backend.inventory.adjust.form.locationPlaceholder'), fromCode, {
        scope: adjustDialog,
        suggestionsApiPath: '/api/wms/locations',
      })
      await adjustDialog.locator('input[inputmode="decimal"]').fill(String(adjustDelta))
      await selectReason(page, adjustDialog, text('wms.backend.inventory.adjust.form.reasonPlaceholder'), text('wms.backend.inventory.adjust.reasons.found'))
      await adjustDialog.getByRole('button', { name: text('wms.backend.inventory.adjust.dialog.submit') }).click()
      await expect(page.getByText(text('wms.backend.inventory.adjust.flash.success')).first()).toBeVisible({ timeout: 10_000 })
      await expect(adjustDialog).toHaveCount(0)

      const moveDialog = await openDialog(page, dictionary, 'wms.backend.inventory.operations.move', 'wms.backend.inventory.move.dialog.title')
      await fillCombobox(page, text('wms.backend.inventory.move.form.variantPlaceholder'), variantSku, {
        scope: moveDialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      await fillCombobox(page, text('wms.backend.inventory.move.form.warehousePlaceholder'), warehouseName, {
        scope: moveDialog,
        suggestionsApiPath: '/api/wms/warehouses',
        waitForEnabledPlaceholder: text('wms.backend.inventory.move.form.fromLocationPlaceholder'),
      })
      await fillCombobox(page, text('wms.backend.inventory.move.form.fromLocationPlaceholder'), fromCode, {
        scope: moveDialog,
        suggestionsApiPath: '/api/wms/locations',
      })
      await fillCombobox(page, text('wms.backend.inventory.move.form.toLocationPlaceholder'), toCode, {
        scope: moveDialog,
        suggestionsApiPath: '/api/wms/locations',
      })
      await moveDialog.locator('input[inputmode="decimal"]').fill(String(moveQty))
      await selectReason(page, moveDialog, text('wms.backend.inventory.move.form.reasonPlaceholder'), text('wms.backend.inventory.move.reasons.transfer'))
      await moveDialog.getByTestId('wms-inventory-move-submit').click()
      await expect(page.getByText(text('wms.backend.inventory.move.flash.success')).first()).toBeVisible({ timeout: 10_000 })
      await expect(moveDialog).toHaveCount(0)

      expect(mutations.map((sent) => new URL(sent.url()).pathname)).toEqual(['/api/wms/inventory/adjust', '/api/wms/inventory/move'])
      const onHandAt = async (locationId: string | null) => {
        expect(locationId).toBeTruthy()
        const rows = await fetchBalancesAtLocation(request, actor.token, locationId ?? '')
        return rows.filter((row) => row.catalog_variant_id === variantId).reduce((sum, row) => sum + toNumber(row.quantity_on_hand), 0)
      }
      expect(await onHandAt(fromLocationId)).toBe(seedQty + adjustDelta - moveQty)
      expect(await onHandAt(toLocationId)).toBe(moveQty)
    } finally {
      try {
        for (const locationId of [fromLocationId, toLocationId]) {
          if (!warehouseId || !locationId || !variantId) continue
          const rows = await fetchBalancesAtLocation(request, actor.token, locationId)
          const onHand = rows.filter((row) => row.catalog_variant_id === variantId).reduce((sum, row) => sum + toNumber(row.quantity_on_hand), 0)
          if (onHand > 0) {
            await postAction(request, actor.token, '/api/wms/inventory/adjust', {
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              warehouseId,
              locationId,
              catalogVariantId: variantId,
              delta: -onHand,
              reason: 'TC-WMS-9312 cleanup',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: scope.userId,
            })
          }
        }
      } finally {
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/inventory-profiles', profileId)
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/locations', toLocationId)
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/locations', fromLocationId)
        await deleteGeneralEntityIfExists(request, actor.token, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, actor.token, productId)
        await actor.cleanup()
      }
    }
  })
})
