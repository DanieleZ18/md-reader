import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { playwright } from '@vitest/browser-playwright'

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^decode-named-character-reference$/,
        replacement: fileURLToPath(
          new URL(
            './node_modules/decode-named-character-reference/index.js',
            import.meta.url,
          ),
        ),
      },
    ],
  },
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
          exclude: ['tests/**/*.browser.test.{ts,tsx}'],
          // Vitest hands out other stylesheets empty; the themes are read
          css: { include: /[\\/]src[\\/]themes[\\/]/ },
        },
      },
      {
        // All dependencies are looked up before the first test. One that turns up
        // in the middle is bundled anew with all the others, and then there are
        // two Reacts on the page ("Invalid hook call").
        optimizeDeps: { entries: ['src/main.tsx', 'tests/*.browser.test.{ts,tsx}'] },
        test: {
          name: 'browser',
          include: ['tests/**/*.browser.test.{ts,tsx}'],
          browser: {
            enabled: true,
            provider: playwright({
              launchOptions: {
                channel: 'msedge',
                ignoreDefaultArgs: ['--hide-scrollbars'],
              },
            }),
            headless: true,
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
})
