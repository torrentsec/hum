import { defineProject } from 'vitest/config';

// Tests for repo tooling (Claude Code hooks), not product code.
export default defineProject({
  test: { name: 'tools', include: ['test/**/*.test.ts'] },
});
