import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'live',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
});
