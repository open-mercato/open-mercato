import {
  createPdfRendererService,
  isInlineDataAssetRequest,
  PdfRendererUnavailableError,
  resolveChromiumExecutablePath,
} from '../renderer'

function request(url: string, resourceType: string, navigation = false) {
  return { url: () => url, resourceType: () => resourceType, isNavigationRequest: () => navigation, abort: async () => {}, continue: async () => {} }
}

describe('shared PDF renderer service', () => {
  it('resolves Chromium from the documents env, its OM alias, puppeteer, then common paths', () => {
    const none = () => false
    expect(resolveChromiumExecutablePath({ DOCUMENTS_PDF_CHROMIUM_PATH: '/a', OM_PDF_CHROMIUM_PATH: '/b' }, none)).toBe('/a')
    expect(resolveChromiumExecutablePath({ OM_PDF_CHROMIUM_PATH: ' /b ' }, none)).toBe('/b')
    expect(resolveChromiumExecutablePath({ PUPPETEER_EXECUTABLE_PATH: '/c' }, none)).toBe('/c')
    expect(resolveChromiumExecutablePath({}, (path) => path === '/usr/bin/chromium')).toBe('/usr/bin/chromium')
    expect(resolveChromiumExecutablePath({}, none)).toBeNull()
  })

  it('only lets inline data images load', () => {
    expect(isInlineDataAssetRequest(request('data:image/png;base64,AA', 'image') as never)).toBe(true)
    expect(isInlineDataAssetRequest(request('https://example.com/x.png', 'image') as never)).toBe(false)
    expect(isInlineDataAssetRequest(request('data:text/html,hi', 'document', true) as never)).toBe(false)
  })

  it('reports availability and renders through the injected renderer with the asset policy', async () => {
    const render = jest.fn(async () => new Uint8Array([1, 2]))
    const service = createPdfRendererService({ render } as never, () => '/usr/bin/chromium')
    expect(service.isAvailable()).toBe(true)
    await expect(service.renderHtml({ html: '<p/>', timeoutMs: 500 })).resolves.toEqual(new Uint8Array([1, 2]))
    expect(render).toHaveBeenCalledWith({ html: '<p/>', executablePath: '/usr/bin/chromium', timeoutMs: 500, isAllowedRequest: isInlineDataAssetRequest })
  })

  it('throws a typed error when Chromium is missing', async () => {
    const service = createPdfRendererService({ render: jest.fn() } as never, () => null)
    expect(service.isAvailable()).toBe(false)
    await expect(service.renderHtml({ html: '' })).rejects.toBeInstanceOf(PdfRendererUnavailableError)
  })
})
