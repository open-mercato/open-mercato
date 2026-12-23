import { defineConfig, devices } from '@playwright/test'

const APP_PORT = Number(process.env.STOREFRONT_E2E_PORT ?? 3110)
const API_PORT = Number(process.env.FIXTURE_API_PORT ?? 3198)
const reuseExistingServer = !process.env.CI

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: { baseURL: `http://localhost:${APP_PORT}`, locale: 'en-US' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
  ],
  webServer: [
    {
      command: 'node e2e/fixture-api/server.mjs',
      url: `http://127.0.0.1:${API_PORT}/__log`,
      env: { FIXTURE_API_PORT: String(API_PORT) },
      reuseExistingServer,
    },
    {
      command: `yarn next dev -p ${APP_PORT}`,
      url: `http://localhost:${APP_PORT}`,
      env: { STOREFRONT_API_URL: `http://127.0.0.1:${API_PORT}` },
      reuseExistingServer,
      timeout: 120_000,
    },
  ],
})
