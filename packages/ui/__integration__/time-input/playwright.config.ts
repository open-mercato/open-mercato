import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: '..',
  testMatch: 'TC-UI-TIME-001-segment-editing.spec.ts',
  timeout: 10_000,
  expect: { timeout: 10_000 },
  retries: 1,
  workers: 1,
  use: { headless: true, timezoneId: 'Europe/Warsaw' },
})
