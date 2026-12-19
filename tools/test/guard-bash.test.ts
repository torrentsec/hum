import { describe, expect, it } from 'vitest';
import { checkCommand } from '../../.claude/hooks/guard-bash.mjs';

const blocked = (cmd: string) => {
  expect(checkCommand(cmd), cmd).not.toBeNull();
};
const allowed = (cmd: string) => {
  expect(checkCommand(cmd), cmd).toBeNull();
};

describe('guard-bash: environment dumps', () => {
  it.each([
    'env',
    'env | grep TFL',
    'printenv',
    'printenv HOME',
    'export -p',
    'declare -px',
    'set',
    'cat /proc/self/environ',
    'node -e "console.log(process.env)"',
    'python3 -c "import os; print(os.environ)"',
    'ls && env',
  ])('blocks %s', blocked);
  it.each([
    'env NODE_ENV=test pnpm test',
    'set -euo pipefail',
    'node -e "console.log(process.env.NODE_ENV)"',
    'echo $HOME',
  ])('allows %s', allowed);
});

describe('guard-bash: secret values and files', () => {
  it.each([
    'echo $TFL_APP_KEY',
    'curl "https://api.tfl.gov.uk/Line/Mode/tube?app_key=${TFL_APP_KEY}"',
    'echo $INGEST_TOKEN',
    'node -e "console.log(process.env.NR_PASSWORD)"',
    'cat .dev.vars',
    'cat workers/live/.dev.vars',
    'source services/nr-ingest/.env',
    'head -1 .env.production',
    'grep KEY services/nr-ingest/.env',
    'cat config/nr-secret.json',
    'cp .dev.vars /tmp/x',
  ])('blocks %s', blocked);
  it.each([
    'cat workers/live/.dev.vars.example',
    'cat services/nr-ingest/env.example',
    'ls -la workers/live/.dev.vars',
    'test -f services/nr-ingest/.env',
    'curl -sS "https://api.tfl.gov.uk/Line/Mode/tube/Status"',
    "jq '.[] | {key: .id}' fixtures/raw/x.json",
    'pnpm -F @hum/live types',
  ])('allows %s', allowed);
});

describe('guard-bash: deploys, history, attribution', () => {
  it.each([
    'npx wrangler deploy',
    'pnpm exec wrangler deploy --env production',
    'npx wrangler versions deploy',
    'npx wrangler secret put TFL_APP_KEY',
    'npx wrangler preview secret put TFL_APP_KEY --name phase-2',
    'pnpm exec wrangler preview base-config secret bulk',
    'npx wrangler pages deploy dist',
    'npx wrangler pages deploy dist --branch main',
    'git push --force origin main',
    'git push -f',
    'git push --force-with-lease origin claude/x',
    'git push origin +main',
    'git commit -m "feat: x\n\nCo-Authored-By: Someone <a@b.c>"',
    'gh pr create --body "Generated with [Claude Code](https://claude.com/claude-code)"',
  ])('blocks %s', blocked);
  it.each([
    'npx wrangler deploy --dry-run --outdir dist',
    'npx wrangler versions upload --preview-alias phase-2',
    'npx wrangler pages deploy dist --branch phase-2',
    'npx wrangler secret list',
    'npx wrangler preview --name phase-2',
    'npx wrangler preview secret list --name phase-2',
    'git push -u origin claude/bold-thompson-ve5z90',
    'git commit -m "chore: scaffold monorepo"',
  ])('allows %s', allowed);
});
