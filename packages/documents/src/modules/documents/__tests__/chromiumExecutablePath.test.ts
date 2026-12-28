jest.mock('puppeteer-core', () => ({
  __esModule: true,
  default: { launch: jest.fn() },
}))

jest.mock('node:fs', () => ({
  ...jest.requireActual<typeof import('node:fs')>('node:fs'),
  existsSync: jest.fn(),
}))

import { existsSync } from 'node:fs'
import { resolveChromiumExecutablePath } from '../lib/pdfRenderer'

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
