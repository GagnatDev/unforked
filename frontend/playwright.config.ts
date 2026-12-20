/// <reference types="node" />
import { defineConfig, devices } from '@playwright/test'

const backendHost = process.env.E2E_BACKEND_HOST ?? '127.0.0.1'
/** Default away from 8080 so local `./gradlew run` is not mistaken for the e2e backend when reusing servers. */
const backendPort = process.env.E2E_BACKEND_PORT ?? '18080'
/** Dedicated port avoids reusing a dev Vite that proxies to the wrong API. */
const vitePort = process.env.E2E_VITE_PORT ?? '4174'
/**
 * Origin of an already-running app (e.g. the production Docker image in CI,
 * which serves the built SPA and the API from one origin). When set, Playwright
 * starts no web servers and points both the browser and the specs' direct API
 * calls (`PLAYWRIGHT_API_ORIGIN`) at it. Unset: the default tsx backend + Vite.
 */
const externalAppUrl = process.env.E2E_APP_URL
if (externalAppUrl) process.env.PLAYWRIGHT_API_ORIGIN ??= externalAppUrl
const baseURL =
  externalAppUrl ??
  process.env.PLAYWRIGHT_BASE_URL ??
  `http://127.0.0.1:${vitePort}`
const e2eApiOrigin = `http://${backendHost}:${backendPort}`

// Recipe persistence specs are tagged @integration; run mocked-only with --grep-invert @integration
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL,
    /** Assertions assume English UI; locks i18next before first navigation. */
    locale: 'en-US',
    storageState: {
      origins: [
        {
          origin: baseURL,
          localStorage: [{ name: 'i18nextLng', value: 'en' }],
        },
      ],
    },
    trace: process.env.CI ? 'on-first-retry' : 'off',
    /** Keeps ISO week / calendar `data-day` aligned with assertions in e2e. */
    timezoneId: 'UTC',
    /**
     * The production build registers a service worker (vite-plugin-pwa; it is
     * off under the Vite dev server), and SW-handled fetches bypass page.route().
     * Block it against an external app so specs mock exactly as they do locally.
     */
    ...(externalAppUrl ? { serviceWorkers: 'block' as const } : {}),
  },
  webServer: externalAppUrl ? undefined : [
    {
      // Node backend with a self-provisioned Testcontainers Postgres + DISABLE_AUTH.
      // `pnpm --filter` resolves the workspace root from the frontend dir.
      command: `pnpm --filter @unforked/backend run e2e:server`,
      env: { E2E_BACKEND_HOST: backendHost, E2E_BACKEND_PORT: backendPort },
      url: `http://${backendHost}:${backendPort}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 180 * 1000,
    },
    {
      command: `VITE_API_URL=${e2eApiOrigin} pnpm exec vite --host 127.0.0.1 --port ${vitePort}`,
      url: baseURL,
      reuseExistingServer: !process.env.CI,
      timeout: 120 * 1000,
    },
  ],
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
