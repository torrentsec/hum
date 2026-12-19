#!/usr/bin/env node
// PreToolUse(Bash) guard. Blocks commands that could leak secrets, deploy to
// production, rewrite remote history or add AI attribution. Exit code 2 blocks
// the call and shows the reason to Claude. Pure logic lives in checkCommand()
// so tools/test/guard-bash.test.ts can exercise it.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SECRET_NAME = String.raw`[A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIALS?|AUTH)[A-Za-z0-9_]*`;

/** @type {Array<[RegExp, string]>} */
const RULES = [
  // --- Dumping the environment -------------------------------------------
  [
    /(?:^|[;&|(]\s*|\bsudo\s+)(?:env|printenv)\s*(?:$|[;&|>)]|-0\b)/,
    'prints environment variables',
  ],
  [/\bprintenv\b/, 'prints environment variables'],
  [/\bexport\s+-p\b/, 'prints exported variables'],
  [/\bdeclare\s+-[a-zA-Z]*[px]/, 'prints exported variables'],
  [/\btypeset\s+-[a-zA-Z]*x/, 'prints exported variables'],
  [/\bcompgen\s+-[ev]\b/, 'lists variables'],
  [/(?:^|[;&|(]\s*)set\s*(?:$|[;&|>)])/, 'prints every shell variable (bare `set`)'],
  [/\/proc\/[\w-]+\/environ\b/, 'reads a process environment'],
  [/\bprocess\.env\b(?!\s*\.\s*\w|\s*\[)/, 'dumps process.env'],
  [/\bos\.environ\b(?!\s*(?:\[|\.get\b))/, 'dumps os.environ'],
  // --- Touching secret values ---------------------------------------------
  [new RegExp(String.raw`\$\{?${SECRET_NAME}\}?`), 'expands a secret-named variable'],
  [
    new RegExp(String.raw`\bprocess\.env\s*(?:\.|\[\s*['"\x60])${SECRET_NAME}`),
    'reads a secret-named variable',
  ],
  [
    new RegExp(String.raw`\bos\.environ(?:\.get\(|\[)\s*['"]${SECRET_NAME}`),
    'reads a secret-named variable',
  ],
  // --- Production deploys and secret management are Daniel's ------------
  [
    /\bwrangler\s+deploy\b(?![^;&|]*--dry-run)/,
    'deploys to production (only `wrangler deploy --dry-run` is allowed)',
  ],
  [/\bwrangler\s+versions\s+deploy\b/, 'promotes a version to production'],
  [/\bwrangler\s+rollback\b/, 'changes production'],
  [/\bwrangler\s+delete\b/, 'deletes a deployed Worker'],
  [
    /\bwrangler\s+(?:preview\s+(?:base-config\s+)?)?secret\s+(?:put|bulk|delete)\b/,
    'writes a Worker secret (Daniel sets secrets, not Claude)',
  ],
  [
    /\bwrangler\s+pages\s+deploy\b(?![^;&|]*--branch[ =](?!(?:main|production)\b))/,
    'deploys Pages to production (pass --branch <preview-branch>)',
  ],
  // --- Git history and attribution ---------------------------------------
  [/\bgit\s+push\b[^;&|]*(?:\s--force(?:-with-lease)?\b|\s-[a-zA-Z]*f\b|\s\+\S)/, 'force-pushes'],
  [/co-authored-by:/i, 'adds an AI co-author trailer (attribution is off in this repo)'],
  [
    /generated with \[?claude/i,
    'adds a "Generated with Claude" line (attribution is off in this repo)',
  ],
];

// Secret files: .dev.vars, .env, .env.<anything but example>, *secret* files, keys.
const SECRET_FILE =
  /(?:^|[\s'"=:/(<])(?:\.dev\.vars(?!\.example\b)(?:\.[\w-]+)?|\.env(?:\.(?!example\b)[\w-]+)?|[\w.-]*secret[\w.-]*\.(?:json|ya?ml|toml|txt|env|ini|conf)|[\w.-]+\.pem|id_(?:rsa|ed25519))(?=$|[\s'";|&)>])/i;
// Pure existence/listing checks on a secret file are fine.
const EXISTENCE_ONLY = /^\s*(?:ls|stat|test\s+-[efs]|\[\s+-[efs])\b[^;&|<>]*$/;

/**
 * @param {string} command
 * @returns {string | null} reason the command is blocked, or null to allow it
 */
export function checkCommand(command) {
  for (const [re, reason] of RULES) {
    if (re.test(command)) return reason;
  }
  if (SECRET_FILE.test(command) && !EXISTENCE_ONLY.test(command)) {
    return 'touches a secret file (.dev.vars, .env*, *secret*, keys)';
  }
  return null;
}

function main() {
  /** @type {{ tool_input?: { command?: unknown } }} */
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.exit(0); // malformed hook input: don't wedge the session
  }
  const command = input.tool_input?.command;
  if (typeof command !== 'string') process.exit(0);
  const reason = checkCommand(command);
  if (reason) {
    process.stderr.write(
      `Blocked by .claude/hooks/guard-bash.mjs: this command ${reason}. ` +
        'See CLAUDE.md "Hard constraints". If Daniel needs to do this, ask him to run it.\n',
    );
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
