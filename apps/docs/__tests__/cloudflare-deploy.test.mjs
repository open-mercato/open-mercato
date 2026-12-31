import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// The docs site is deployed as a static-assets-only Cloudflare Worker by
// .github/workflows/docs-deploy.yml. These checks pin the pieces that must stay in
// sync: the Worker serves the Docusaurus build on the canonical docs host, without
// redirecting the slash-less canonical URLs Docusaurus emits, and the workflow runs
// the wrangler version locked in yarn.lock instead of installing one with npm.
const wranglerConfigUrl = new URL('../wrangler.jsonc', import.meta.url);
const workflowUrl = new URL('../../../.github/workflows/docs-deploy.yml', import.meta.url);
const packageJsonUrl = new URL('../package.json', import.meta.url);
const docusaurusConfigUrl = new URL('../docusaurus.config.ts', import.meta.url);

async function readWranglerConfig() {
  const source = await readFile(wranglerConfigUrl, 'utf8');
  return JSON.parse(source.replace(/^\s*\/\/.*$/gm, ''));
}

test('wrangler config serves the Docusaurus build as static assets only', async () => {
  const config = await readWranglerConfig();
  assert.equal(config.main, undefined, 'the docs Worker must not run a script');
  assert.equal(config.assets.directory, './build');
  assert.equal(config.assets.not_found_handling, '404-page');
  assert.equal(
    config.assets.html_handling,
    'drop-trailing-slash',
    'Docusaurus canonical URLs have no trailing slash, so they must be served without a redirect',
  );
});

test('wrangler custom domain matches the docusaurus site url', async () => {
  const config = await readWranglerConfig();
  const docusaurusConfig = await readFile(docusaurusConfigUrl, 'utf8');
  const urlMatch = docusaurusConfig.match(/^\s*url:\s*['"]([^'"]+)['"]/m);
  assert.ok(urlMatch, 'docusaurus.config.ts must declare a top-level `url`');
  assert.deepEqual(config.routes, [{ pattern: new URL(urlMatch[1]).host, custom_domain: true }]);
});

test('wrangler is a locked devDependency of the docs workspace', async () => {
  const packageJson = JSON.parse(await readFile(packageJsonUrl, 'utf8'));
  assert.match(packageJson.devDependencies?.wrangler ?? '', /^\^4\./);
});

test('deploy workflow builds apps/docs and deploys it with the locked wrangler', async () => {
  const workflow = await readFile(workflowUrl, 'utf8');
  for (const expected of [
    '- apps/docs/**',
    'workflow_dispatch:',
    "if: github.ref == 'refs/heads/main'",
    'timeout-minutes: 30',
    'yarn workspaces focus open-mercato-docs',
    'CLOUDFLARE_API_TOKEN: op://open-mercato-docs/cloudflare/api-token',
    'CLOUDFLARE_ACCOUNT_ID: op://open-mercato-docs/cloudflare/account-id',
    'apiToken: ${{ steps.cloudflare.outputs.CLOUDFLARE_API_TOKEN }}',
    'accountId: ${{ steps.cloudflare.outputs.CLOUDFLARE_ACCOUNT_ID }}',
    'workingDirectory: apps/docs',
    'packageManager: yarn',
    'command: deploy',
  ]) {
    assert.ok(workflow.includes(expected), `docs-deploy.yml must contain \`${expected}\``);
  }
  assert.match(
    workflow,
    /uses: cloudflare\/wrangler-action@[0-9a-f]{40} # v4\./,
    'the action that receives the Cloudflare token must be pinned to a v4 commit SHA',
  );
  assert.ok(!workflow.includes('wranglerVersion'), 'the workflow must use the wrangler version from yarn.lock');
});
