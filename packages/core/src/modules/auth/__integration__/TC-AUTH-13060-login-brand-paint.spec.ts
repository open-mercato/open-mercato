import { expect, test, type Browser, type CDPSession } from '@playwright/test';

const MAIN_BACKGROUND = `
.om-login-brand-panel {
  background:
    radial-gradient(ellipse 34% 40% at 96% 42%, color-mix(in srgb, var(--brand-lime) 60%, transparent), transparent 76%),
    radial-gradient(ellipse 70% 38% at 14% 36%, var(--card) 15%, transparent 78%),
    radial-gradient(ellipse 52% 46% at 62% 102%, var(--brand-yellow), transparent 78%),
    radial-gradient(ellipse 52% 68% at 92% 72%, var(--brand-violet), transparent 82%),
    radial-gradient(ellipse 62% 52% at 16% 94%, var(--brand-lime), transparent 82%),
    var(--card) !important;
}
`;

const PROFILES = [
  { name: 'desktop', viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, mobile: false },
  { name: 'phone', viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, mobile: true },
] as const;

type PaintProfile = (typeof PROFILES)[number];
type PaintVariant = 'main' | 'replacement';
type RasterTrace = { traceEvents: { name: string; ph: string; dur?: number }[] };

async function finishRasterTrace(session: CDPSession): Promise<number> {
  const completed = new Promise<string | undefined>((resolve) => {
    session.once('Tracing.tracingComplete', (event) => resolve(event.stream));
  });
  await session.send('Tracing.end');
  const handle = await completed;
  if (!handle) throw new Error('[internal] Chromium did not return a paint trace');

  const chunks: Buffer[] = [];
  try {
    let eof = false;
    while (!eof) {
      const chunk = await session.send('IO.read', { handle });
      chunks.push(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'));
      eof = chunk.eof;
    }
  } finally {
    await session.send('IO.close', { handle });
  }

  const trace: RasterTrace = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const microseconds = trace.traceEvents
    .filter((event) => event.name === 'RasterTask' && event.ph === 'X')
    .reduce((duration, event) => duration + (event.dur ?? 0), 0);
  return Math.round(microseconds / 100) / 10;
}

async function measureLoginPaint(
  browser: Browser,
  baseURL: string,
  profile: PaintProfile,
  variant: PaintVariant,
  capture: boolean,
) {
  const context = await browser.newContext({
    baseURL,
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.mobile,
    hasTouch: profile.mobile,
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    const client = await context.newCDPSession(page);
    await client.send('Network.setCacheDisabled', { cacheDisabled: true });
    if (profile.mobile) {
      await client.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await client.send('Network.emulateNetworkConditions', {
        offline: false, latency: 60, downloadThroughput: 200_000, uploadThroughput: 75_000,
        connectionType: 'cellular4g',
      });
    }
    await page.addInitScript((background) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(background);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }, variant === 'main' ? MAIN_BACKGROUND : '');

    const trace = await browser.newBrowserCDPSession();
    let rasterMs: number;
    try {
      await trace.send('Tracing.start', {
        categories: 'devtools.timeline,disabled-by-default-devtools.timeline',
        transferMode: 'ReturnAsStream',
      });
      try {
        const response = await page.goto('/login', { waitUntil: 'commit' });
        expect(response?.status()).toBe(200);
        await page.waitForFunction(() => {
          const firstPaint = performance.getEntriesByName('first-contentful-paint')[0];
          return firstPaint && performance.now() >= firstPaint.startTime + 300;
        });
      } finally {
        rasterMs = await finishRasterTrace(trace);
      }
    } finally {
      await trace.detach();
    }

    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    const panel = page.getByTestId('login-brand-panel');
    await expect(panel).toHaveAttribute('aria-hidden', 'true');
    const paint = await panel.evaluate((element) => {
      const background = getComputedStyle(element);
      return {
        layers: background.backgroundImage.match(/radial-gradient\(/g)?.length ?? 0,
        repeats: background.backgroundRepeat.split(',').map((repeat) => repeat.trim()),
        filter: background.filter,
        animation: background.animationName,
        firstPaintMs: performance.getEntriesByName('first-contentful-paint')[0].startTime,
      };
    });
    expect(paint.layers).toBe(5);
    expect(paint.repeats.slice(0, paint.layers)).toEqual(
      Array<string>(paint.layers).fill(variant === 'main' ? 'repeat' : 'no-repeat'),
    );
    expect(paint.filter).toBe('none');
    expect(paint.animation).toBe('none');
    expect(rasterMs).toBeGreaterThan(0);
    const screenshot = capture ? await page.screenshot({ scale: 'css' }) : undefined;
    return { rasterMs, firstPaintMs: paint.firstPaintMs, screenshot };
  } finally {
    await context.close();
  }
}

test.describe('TC-AUTH-13060: login background paint on the built route', () => {
  for (const profile of PROFILES) {
    for (const sample of [1, 2, 3, 4, 5]) {
      test(`${profile.name} cold-load comparison ${sample}`, async ({ browser, baseURL }, testInfo) => {
        if (!baseURL) throw new Error('[internal] This test requires the integration app URL');
        const variants: PaintVariant[] = sample % 2 === 0 ? ['replacement', 'main'] : ['main', 'replacement'];
        for (const variant of variants) {
          const { screenshot, ...paint } = await measureLoginPaint(browser, baseURL, profile, variant, sample === 1);
          const result = JSON.stringify({ profile: profile.name, sample, variant, ...paint });
          process.stdout.write(`[login-brand-paint] ${result}\n`);
          await testInfo.attach(`paint-${variant}.json`, { body: result, contentType: 'application/json' });
          if (screenshot) await testInfo.attach(`login-${variant}.png`, { body: screenshot, contentType: 'image/png' });
        }
      });
    }
  }
});
