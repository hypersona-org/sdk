import { defineConfig } from 'vitest/config'

/** `npm run histories`: a long round of random histories. See "Random histories" in DEVELOPING.md. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/histories/long.check.ts'],
    silent: false,
  },
})
