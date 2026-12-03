import {
  request as playwrightRequest,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
} from '@playwright/test'

/**
 * Browser contexts that a server-side visitor classifier treats as a person, not a bot.
 *
 * The integration suite runs headless Chromium: its user agent contains `HeadlessChrome` and
 * `navigator.webdriver` is `true`, and both mark the visitor as a bot by design (no production
 * bypass exists). Specs that must be recorded as a human visit (for example sales quote view
 * tracking) open a dedicated context whose user agent is the headed Chrome user agent of the
 * same Chromium version, with `navigator.webdriver` reported as `false`.
 */

const DEFAULT_CHROME_VERSION = '131.0.0.0'

function resolveBaseUrl(): string {
  return process.env.BASE_URL?.trim() || 'http://localhost:3000'
}

function platformToken(): string {
  if (process.platform === 'darwin') return 'Macintosh; Intel Mac OS X 10_15_7'
  if (process.platform === 'win32') return 'Windows NT 10.0; Win64; x64'
  return 'X11; Linux x86_64'
}

/**
 * The reduced user agent headed desktop Chrome sends for the given Chromium version
 * (`Chrome/<major>.0.0.0`), on the platform the tests run on.
 */
export function humanLikeUserAgent(chromiumVersion: string = DEFAULT_CHROME_VERSION): string {
  const major = chromiumVersion.split('.')[0]?.trim() || DEFAULT_CHROME_VERSION.split('.')[0]
  return `Mozilla/5.0 (${platformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}

/**
 * Opens a browser context that looks like a person using headed Chrome: the headed user agent
 * of the bundled Chromium version (from `browser.version()`) and `navigator.webdriver === false`.
 * A hand-built context does not inherit the config's `use.baseURL`, so it is set here. The
 * caller owns the context and MUST close it (in `finally`).
 */
export async function createHumanLikeContext(
  browser: Browser,
  options: BrowserContextOptions = {},
): Promise<BrowserContext> {
  const context = await browser.newContext({
    baseURL: resolveBaseUrl(),
    ...options,
    userAgent: humanLikeUserAgent(browser.version()),
  })
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', {
      configurable: true,
      get: () => false,
    })
  })
  return context
}

/**
 * An API request context with no cookies and the same human-like user agent, for specs that
 * call anonymous endpoints which classify the visitor. Pass the `browser` fixture to match the
 * bundled Chromium version. The caller MUST dispose it (in `finally`).
 */
export async function createHumanLikeRequestContext(
  browser?: Browser,
  extraHTTPHeaders: Record<string, string> = {},
): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    baseURL: resolveBaseUrl(),
    userAgent: humanLikeUserAgent(browser?.version()),
    extraHTTPHeaders,
  })
}
