#!/usr/bin/env node
// PreToolUse(Bash) guard. Exit code 2 blocks the call and shows the reason to
// Claude. The rules live in ./lib/guard-rules.mjs (tested by
// tools/test/guard-bash.test.ts). main() runs unconditionally and fails closed:
// any error blocks the command rather than letting it through.
import { readFileSync } from 'node:fs';
import { checkCommand } from './lib/guard-rules.mjs';

/** @param {string} msg */
function block(msg) {
  process.stderr.write(`Blocked by .claude/hooks/guard-bash.mjs: ${msg}\n`);
  process.exit(2);
}

try {
  /** @type {{ tool_input?: { command?: unknown } }} */
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const command = input.tool_input?.command;
  if (typeof command === 'string') {
    const reason = checkCommand(command);
    if (reason) {
      block(
        `this command ${reason}. See CLAUDE.md "Hard constraints". ` +
          'If Daniel needs to do this, ask him to run it.',
      );
    }
  }
} catch (err) {
  block(
    `the guard failed (${err instanceof Error ? err.message : String(err)}), so it fails closed.`,
  );
}
