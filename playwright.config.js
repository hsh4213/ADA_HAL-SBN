// @ts-check
import { defineConfig, devices } from '@playwright/test';

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// import dotenv from 'dotenv';
// import path from 'path';
// dotenv.config({ path: path.resolve(__dirname, '.env') });

/**
 * @see https://playwright.dev/docs/test-configuration
 */
export default defineConfig({
  testDir: './tests',
  timeout: 150000,
  /* Clear previous reports before the run; build + open the dashboard after it. */
  globalSetup: './global-setup.js',
  globalTeardown: './global-teardown.js',
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. Limit local concurrency so 7 browser
     projects do not overwhelm the slow external QA site (which caused navigation
     timeouts and screenshots to be cut off mid-capture). */
  workers: process.env.CI ? 1 : 3,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: [ 
    ['html', { outputFolder: 'playwright-report', open: 'never' }], 
    ['json', { outputFile: 'reports/test-results.json' }] ],
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  
  use: {
  headless: true,
  viewport: { width: 1280, height: 720 },
  screenshot: 'only-on-failure',
  // Do not pin a fixed size: let each project record at its own viewport aspect
  // ratio so mobile (portrait) videos are not stretched into desktop landscape.
  video: 'retain-on-failure',
  trace: 'retain-on-failure',
  actionTimeout: 15000,
  navigationTimeout: 60000,
},

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'chromium',
      use: { 
        ...devices['Desktop Chrome'], 
        browserName: 'chromium' }
    },

    {
      name: 'firefox',
      use: { 
        ...devices['Desktop Firefox'], 
        browserName: 'firefox' }
    },

    {
      name: 'webkit',
      use: { 
        ...devices['Desktop Safari'], 
        browserName: 'webkit' }
    },

    /* Test against mobile viewports. */
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'] }
    },
    {
      name: 'Mobile Safari',
      use: { ...devices['iPhone 12'] }
    },

    /* Test against branded browsers. */
    {
      name: 'Microsoft Edge',
      use: { ...devices['Desktop Edge'], channel: 'msedge' }
    },
    {
      name: 'Google Chrome',
      use: { ...devices['Desktop Chrome'], channel: 'chrome' }
    }
  ],

  /* Run your local dev server before starting the tests */
  webServer: {
    command: 'npm run start',
    url: 'http://localhost:3000',
    reuseExistingServer: !process.env.CI,
  },
});
