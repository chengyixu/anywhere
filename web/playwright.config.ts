import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  testDir: fileURLToPath(new URL('./tests', import.meta.url)),
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  timeout: 25_000,
  reporter: 'list',
  outputDir: fileURLToPath(new URL('./test-results', import.meta.url)),
  use: { baseURL: 'http://127.0.0.1:4178', trace: 'retain-on-failure', launchOptions: { ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) } },
  webServer: {
    command: 'node node_modules/vite/bin/vite.js --config web/vite.config.ts --port 4178 --strictPort',
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    url: 'http://127.0.0.1:4178',
    reuseExistingServer: false,
  },
});
