import { defineConfig } from 'vitest/config';

// One root runner over every workspace package. Each package owns its own
// vitest.config.ts (defineProject) so it can also be tested in isolation.
export default defineConfig({
  test: {
    projects: ['packages/*', 'apps/*', 'workers/*', 'services/*', 'tools'],
    passWithNoTests: true,
  },
});
