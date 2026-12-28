jest.mock('puppeteer-core', () => ({
  __esModule: true,
  default: { launch: jest.fn() },
}))

jest.mock('node:fs', () => ({
  ...jest.requireActual<typeof import('node:fs')>('node:fs'),
  existsSync: jest.fn(),
}))

import { existsSync } from 'node:fs'

import {
  createPdfRenderer,
  resolveChromiumExecutablePath,
  PdfRenderOutputTooLargeError,
  PdfRenderOverloadedError,
  PdfRenderTimeoutError,
  type PdfBrowser,
  type PdfBrowserLauncher,
  type PdfAssetRequest,
  type PdfPage,
} from '../lib/pdfRenderer'

describe('Chromium executable path resolution', () => {
  const commonPaths = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]

  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env })
    delete process.env.DOCUMENTS_PDF_CHROMIUM_PATH
    delete process.env.PUPPETEER_EXECUTABLE_PATH
    jest.mocked(existsSync).mockReset().mockReturnValue(false)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('prefers the trimmed Documents path without probing the filesystem', () => {
    process.env.DOCUMENTS_PDF_CHROMIUM_PATH = '  /custom/documents-chromium  '
    process.env.PUPPETEER_EXECUTABLE_PATH = '/custom/puppeteer-chromium'

    expect(resolveChromiumExecutablePath()).toBe('/custom/documents-chromium')
    expect(existsSync).not.toHaveBeenCalled()
  })

  it.each([undefined, '', ' \t\n '])('uses the trimmed Puppeteer path when the Documents path is %p', (documentsPath) => {
    if (documentsPath !== undefined) process.env.DOCUMENTS_PDF_CHROMIUM_PATH = documentsPath
    process.env.PUPPETEER_EXECUTABLE_PATH = '  /custom/puppeteer-chromium  '

    expect(resolveChromiumExecutablePath()).toBe('/custom/puppeteer-chromium')
    expect(existsSync).not.toHaveBeenCalled()
  })

  it.each(commonPaths)('finds %s in the existing common-path order and stops probing', (availablePath) => {
    const availableIndex = commonPaths.indexOf(availablePath)
    jest.mocked(existsSync).mockImplementation((path) => commonPaths.slice(availableIndex).includes(String(path)))

    expect(resolveChromiumExecutablePath()).toBe(availablePath)
    expect(jest.mocked(existsSync).mock.calls.map(([path]) => path)).toEqual(commonPaths.slice(0, availableIndex + 1))
  })

  it.each(['', ' \t\n '])('probes common paths when both configured paths are %p', (configuredPath) => {
    process.env.DOCUMENTS_PDF_CHROMIUM_PATH = configuredPath
    process.env.PUPPETEER_EXECUTABLE_PATH = configuredPath
    jest.mocked(existsSync).mockImplementation((path) => path === '/usr/bin/chromium')

    expect(resolveChromiumExecutablePath()).toBe('/usr/bin/chromium')
  })

  it('returns null when neither configuration nor a common executable is available', () => {
    expect(resolveChromiumExecutablePath()).toBeNull()
    expect(jest.mocked(existsSync).mock.calls.map(([path]) => path)).toEqual(commonPaths)
  })

  it('reads the current environment on each call', () => {
    process.env.DOCUMENTS_PDF_CHROMIUM_PATH = '/custom/first-chromium'
    expect(resolveChromiumExecutablePath()).toBe('/custom/first-chromium')

    process.env.DOCUMENTS_PDF_CHROMIUM_PATH = '/custom/second-chromium'
    expect(resolveChromiumExecutablePath()).toBe('/custom/second-chromium')
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => { resolve = next })
  return { promise, resolve }
}

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

function makePage(pdf: () => Promise<ReadableStream<Uint8Array>>): PdfPage {
  return {
    setJavaScriptEnabled: jest.fn(async () => undefined),
    setRequestInterception: jest.fn(async () => undefined),
    on: jest.fn(),
    setContent: jest.fn(async () => undefined),
    createPDFStream: jest.fn(pdf),
    close: jest.fn(async () => undefined),
  }
}

function makeBrowser(pageFactory: () => PdfPage): PdfBrowser {
  return {
    connected: true,
    newPage: jest.fn(async () => pageFactory()),
    close: jest.fn(async () => undefined),
    on: jest.fn(),
    process: jest.fn(() => ({ kill: jest.fn() })),
  }
}

const renderInput = {
  html: '<p>Safe</p>',
  executablePath: '/usr/bin/chromium',
  isAllowedRequest: () => false,
}

describe('process-local PDF renderer', () => {
  it('reuses one sandboxed browser and creates an isolated page per export', async () => {
    const page = makePage(async () => streamOf(new Uint8Array([1, 2, 3])))
    const browser = makeBrowser(() => page)
    const launch = jest.fn(async () => browser) as PdfBrowserLauncher
    const renderer = createPdfRenderer(launch)

    await expect(renderer.render(renderInput)).resolves.toEqual(new Uint8Array([1, 2, 3]))
    await expect(renderer.render(renderInput)).resolves.toEqual(new Uint8Array([1, 2, 3]))

    expect(launch).toHaveBeenCalledTimes(1)
    expect(browser.newPage).toHaveBeenCalledTimes(2)
    expect(page.createPDFStream).toHaveBeenCalledWith({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
    })
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({
      args: [],
      headless: true,
    }))
    expect(JSON.stringify(launch.mock.calls[0]?.[0])).not.toMatch(/no-sandbox|disable-setuid-sandbox/)
    await renderer.dispose()
  })

  it('rejects work beyond the bounded concurrency and queue capacity', async () => {
    const pending = deferred<ReadableStream<Uint8Array>>()
    const entered = deferred<void>()
    const page = makePage(async () => {
      entered.resolve()
      return pending.promise
    })
    const renderer = createPdfRenderer(
      async () => makeBrowser(() => page),
      { maxConcurrency: 1, maxQueue: 0, renderTimeoutMs: 1_000 },
    )

    const first = renderer.render(renderInput)
    await entered.promise
    await expect(renderer.render(renderInput)).rejects.toBeInstanceOf(PdfRenderOverloadedError)
    pending.resolve(streamOf(new Uint8Array([1])))
    await expect(first).resolves.toEqual(new Uint8Array([1]))
    await renderer.dispose()
  })

  it('times out queued acquisition instead of retaining an unbounded waiter', async () => {
    const pending = deferred<ReadableStream<Uint8Array>>()
    const entered = deferred<void>()
    const renderer = createPdfRenderer(
      async () => makeBrowser(() => makePage(async () => {
        entered.resolve()
        return pending.promise
      })),
      {
        maxConcurrency: 1,
        maxQueue: 1,
        acquireTimeoutMs: 10,
        renderTimeoutMs: 1_000,
      },
    )

    const first = renderer.render(renderInput)
    await entered.promise
    await expect(renderer.render(renderInput)).rejects.toBeInstanceOf(PdfRenderOverloadedError)
    pending.resolve(streamOf(new Uint8Array([1])))
    await first
    await renderer.dispose()
  })

  it('retains render capacity until page teardown settles', async () => {
    const closePending = deferred<void>()
    const closeStarted = deferred<void>()
    const page = makePage(async () => streamOf(new Uint8Array([1])))
    page.close = jest.fn(async () => {
      closeStarted.resolve()
      return closePending.promise
    })
    const renderer = createPdfRenderer(
      async () => makeBrowser(() => page),
      { maxConcurrency: 1, maxQueue: 0, pageCloseTimeoutMs: 1_000 },
    )
    const first = renderer.render(renderInput)
    await closeStarted.promise

    await expect(renderer.render(renderInput)).rejects.toBeInstanceOf(PdfRenderOverloadedError)
    closePending.resolve()
    await expect(first).resolves.toEqual(new Uint8Array([1]))
    await renderer.dispose()
  })

  it('invalidates a browser after a render deadline and relaunches next time', async () => {
    const firstBrowser = makeBrowser(() => makePage(async () => new Promise<ReadableStream<Uint8Array>>(() => undefined)))
    const secondBrowser = makeBrowser(() => makePage(async () => streamOf(new Uint8Array([2]))))
    const launch = jest.fn()
      .mockResolvedValueOnce(firstBrowser)
      .mockResolvedValueOnce(secondBrowser) as PdfBrowserLauncher
    const renderer = createPdfRenderer(launch, { renderTimeoutMs: 10 })

    await expect(renderer.render(renderInput)).rejects.toBeInstanceOf(PdfRenderTimeoutError)
    await expect(renderer.render(renderInput)).resolves.toEqual(new Uint8Array([2]))
    expect(launch).toHaveBeenCalledTimes(2)
    expect(firstBrowser.close).toHaveBeenCalled()
    await renderer.dispose()
  })

  it('cancels an oversized PDF stream and invalidates Chromium before materialization', async () => {
    const cancelled = jest.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
        controller.enqueue(new Uint8Array([4, 5, 6]))
      },
      cancel: cancelled,
    })
    const browser = makeBrowser(() => makePage(async () => stream))
    const renderer = createPdfRenderer(
      async () => browser,
      { maxOutputBytes: 5 },
    )

    await expect(renderer.render(renderInput)).rejects.toBeInstanceOf(PdfRenderOutputTooLargeError)
    expect(cancelled).toHaveBeenCalledWith('PDF output exceeded its byte limit')
    expect(browser.close).toHaveBeenCalled()
    await renderer.dispose()
  })

  it('swallows continue and abort rejection during page teardown races', async () => {
    let requestListener: ((request: PdfAssetRequest) => void) | undefined
    const allowed = {
      url: () => 'data:image/png;base64,allowed',
      resourceType: () => 'image',
      isNavigationRequest: () => false,
      continue: jest.fn(async () => { throw new Error('page already closed') }),
      abort: jest.fn(async () => undefined),
    }
    const blocked = {
      url: () => 'https://attacker.example/image.png',
      resourceType: () => 'image',
      isNavigationRequest: () => false,
      continue: jest.fn(async () => undefined),
      abort: jest.fn(async () => { throw new Error('session closed') }),
    }
    const page = makePage(async () => streamOf(new Uint8Array([1])))
    page.on = jest.fn((_event, listener) => { requestListener = listener })
    page.setContent = jest.fn(async () => {
      requestListener?.(allowed)
      requestListener?.(blocked)
      await Promise.resolve()
    })
    const renderer = createPdfRenderer(async () => makeBrowser(() => page))

    await expect(renderer.render({
      ...renderInput,
      isAllowedRequest: (request) => request === allowed,
    })).resolves.toEqual(new Uint8Array([1]))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(allowed.continue).toHaveBeenCalled()
    expect(blocked.abort).toHaveBeenCalled()
    await renderer.dispose()
  })
})
