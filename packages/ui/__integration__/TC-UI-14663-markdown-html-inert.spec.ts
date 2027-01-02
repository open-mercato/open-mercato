import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'

export const integrationMeta = { dependsOnModules: ['catalog'] }

test.describe('TC-UI-14663: Markdown editor shows stored HTML as inert text', () => {
  test('neutralizes stored HTML tags and dangerous attributes while preserving formatting and normal editing', async ({
    page,
    request,
    baseURL,
  }) => {
    test.slow()
    const stamp = Date.now()
    const token = await getAuthToken(request, 'admin')
    let productId: string | null = null

    const description = [
      `Intro paragraph ${stamp}`,
      '',
      '<iframe srcdoc="<form action=\'/api/auth/users\' enctype=\'text/plain\' method=\'POST\'><button>Go</button></form>" style="position:fixed;inset:0;opacity:0"></iframe>',
      '',
      '<form action="/api/auth/users" method="POST"><input name="x" value="1" /><button type="submit">InjectedSubmit</button></form>',
      '',
      '<div style="position:fixed;inset:0">Fixed div marker</div>',
      '',
      'Inline <span style="position:fixed;inset:0">Fixed span marker</span> and <script>window.__omXssMarker = true</script>',
      '',
      '<img src="/favicon.ico" alt="Safe marker image" class="fixed inset-0" style="position:fixed;inset:0" width="32" height="32" />',
      '',
      '<img src=\'/favicon.ico" style="position:fixed;inset:0\' width="32" />',
      '',
      'Unsafe link [BadLink](javascript:alert(1)) and safe link [SafeLink](https://example.com)',
      '',
      'Formatting: <u>underlined word</u>, <code>inline html code</code>, H<sub>2</sub>O, x<sup>2</sup>',
      '',
      '```html',
      `<iframe srcdoc="code-block-${stamp}"></iframe>`,
      '```',
      '',
      '| Column A | Column B |',
      '| --- | --- |',
      '| <form><button>CellInjected</button></form> | <u>CellUnderlined</u> |',
    ].join('\n')

    try {
      const createResponse = await apiRequest(request, 'POST', '/api/catalog/products', {
        token,
        data: {
          title: `QA Markdown HTML Inert ${stamp}`,
          sku: `qa-md-html-${stamp}`,
          description,
          metadata: { __useMarkdown: true },
        },
      })
      expect(createResponse.ok(), `Failed to create product: ${createResponse.status()}`).toBeTruthy()
      const created = (await readJsonSafe(createResponse)) as { id?: unknown }
      productId = typeof created.id === 'string' ? created.id : null
      expect(productId, 'Expected created product id').toBeTruthy()

      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.goto(`/backend/catalog/products/${encodeURIComponent(productId as string)}`, {
        waitUntil: 'domcontentloaded',
      })
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', {
        timeout: 15_000,
      })

      const editorContainer = page.getByTestId('mdx-editor-container')
      const prose = editorContainer.locator('.om-mdx-prose').first()
      await expect(prose).toBeVisible({ timeout: 15_000 })
      await expect(prose).toContainText(`Intro paragraph ${stamp}`)
      await expect(prose.locator('img[alt="Safe marker image"]')).toBeVisible({ timeout: 10_000 })
      await expect(editorContainer.getByTestId('mdx-parse-error-banner')).toHaveCount(0)

      // Dangerous HTML tags must not become live DOM elements inside the editor content
      const domAudit = await prose.evaluate((root) => {
        const iframes = root.querySelectorAll('iframe').length
        const forms = root.querySelectorAll('form').length
        const inputs = root.querySelectorAll('input').length
        const scripts = root.querySelectorAll('script').length
        const links = root.querySelectorAll('link').length
        const injectedButtons = Array.from(root.querySelectorAll('button')).filter((btn) =>
          ['Go', 'InjectedSubmit', 'CellInjected'].includes((btn.textContent ?? '').trim()),
        ).length
        const fixedElements = Array.from(root.querySelectorAll('*'))
          .filter((el) => {
            if (el.closest('.cm-editor') || (el.tagName === 'SELECT' && el.getAttribute('aria-hidden') === 'true')) {
              return false
            }
            const computed = window.getComputedStyle(el)
            return computed.position === 'fixed'
          })
          .map((el) => `${el.tagName}:${el.className}`)
        const markerImg = root.querySelector<HTMLImageElement>('img[alt="Safe marker image"]')
        const markerImgInfo = markerImg
          ? {
              hasFixedClass: markerImg.classList.contains('fixed') || markerImg.classList.contains('inset-0'),
              inlineStylePosition: markerImg.style.position,
              src: markerImg.getAttribute('src') ?? '',
              width: markerImg.getAttribute('width'),
              height: markerImg.getAttribute('height'),
            }
          : null

        const underlinedNode = Array.from(root.querySelectorAll('span, u')).find(
          (el) => (el.textContent ?? '').trim() === 'underlined word',
        )
        const isUnderlined = underlinedNode
          ? underlinedNode.tagName === 'U'
            || window.getComputedStyle(underlinedNode).textDecorationLine.includes('underline')
          : false

        return {
          iframes,
          forms,
          inputs,
          scripts,
          links,
          injectedButtons,
          fixedElements,
          markerImgInfo,
          isUnderlined,
          hasSub: Array.from(root.querySelectorAll('sub')).some((el) => el.textContent === '2'),
          hasSup: Array.from(root.querySelectorAll('sup')).some((el) => el.textContent === '2'),
          hasCode: Array.from(root.querySelectorAll('code')).some((el) => el.textContent === 'inline html code'),
          hasBadAnchor: Array.from(root.querySelectorAll('a')).some((el) => (el.textContent ?? '').trim() === 'BadLink'),
          hasSafeAnchor: Array.from(root.querySelectorAll('a')).some(
            (el) => (el.textContent ?? '').trim() === 'SafeLink' && el.getAttribute('href') === 'https://example.com',
          ),
          xssMarker: (window as unknown as { __omXssMarker?: unknown }).__omXssMarker ?? null,
        }
      })

      expect(domAudit.iframes).toBe(0)
      expect(domAudit.forms).toBe(0)
      expect(domAudit.inputs).toBe(0)
      expect(domAudit.scripts).toBe(0)
      expect(domAudit.links).toBe(0)
      expect(domAudit.injectedButtons).toBe(0)
      expect(domAudit.fixedElements).toEqual([])
      expect(domAudit.hasBadAnchor).toBe(false)
      expect(domAudit.hasSafeAnchor).toBe(true)
      expect(domAudit.xssMarker).toBeNull()

      // Safe image attributes preserved, dangerous class/style stripped
      expect(domAudit.markerImgInfo).not.toBeNull()
      expect(domAudit.markerImgInfo?.hasFixedClass).toBe(false)
      expect(domAudit.markerImgInfo?.inlineStylePosition).toBe('')
      expect(domAudit.markerImgInfo?.width).toBe('32')
      expect(domAudit.markerImgInfo?.height).toBe('32')

      // Legitimate editor formatting preserved
      expect(domAudit.isUnderlined).toBe(true)
      expect(domAudit.hasSub).toBe(true)
      expect(domAudit.hasSup).toBe(true)
      expect(domAudit.hasCode).toBe(true)

      // Stored HTML is still visible as text, and fenced code block is intact
      await expect(prose).toContainText('<iframe')
      await expect(prose).toContainText('<form action="/api/auth/users" method="POST">')
      await expect(prose).toContainText('Fixed div marker')
      await expect(prose).toContainText('Fixed span marker')
      await expect(prose).toContainText('<script>window.__omXssMarker = true</script>')
      await expect(prose).toContainText('<img src=\'/favicon.ico" style="position:fixed;inset:0\' width="32" />')
      await expect(prose).toContainText('[BadLink](javascript:alert(1))')
      await expect(prose).toContainText('<form><button>CellInjected</button></form>')
      await expect(prose.locator('.cm-content')).toContainText(`<iframe srcdoc="code-block-${stamp}"></iframe>`)

      // Opening the record must not mutate the stored description
      const getResponse = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId as string)}`,
        { token },
      )
      expect(getResponse.ok()).toBeTruthy()
      const listPayload = (await readJsonSafe(getResponse)) as { items?: Array<{ description?: string }> }
      expect(listPayload.items?.[0]?.description).toBe(description)

      // Round-trip through source mode with an added HTML tag and legitimate markdown
      const sourceModeButton = editorContainer.getByRole('radio', { name: 'Source mode' })
      await expect(sourceModeButton).toBeVisible({ timeout: 10_000 })
      await sourceModeButton.click()

      const cmContent = editorContainer.locator('.cm-content').last()
      await expect(cmContent).toBeVisible({ timeout: 10_000 })
      await cmContent.click()
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End')
      await page.keyboard.press('Enter')
      await page.keyboard.press('Enter')
      await page.keyboard.type('Edited **bold** text <iframe srcdoc="from-source"></iframe>')

      const richTextButton = editorContainer.getByRole('radio', { name: 'Rich text' })
      await richTextButton.click()

      await expect(prose).toBeVisible({ timeout: 10_000 })
      await expect(editorContainer.getByTestId('mdx-parse-error-banner')).toHaveCount(0)
      await expect(prose.locator('iframe')).toHaveCount(0)
      await expect(prose.locator('strong', { hasText: 'bold' })).toBeVisible()
      await expect(prose).toContainText('<iframe srcdoc="from-source"></iframe>')
    } finally {
      await deleteCatalogProductIfExists(request, token, productId)
    }
  })
})
