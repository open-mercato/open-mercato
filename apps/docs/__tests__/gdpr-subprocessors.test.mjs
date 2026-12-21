import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const docsRoot = resolve(repoRoot, 'apps/docs');
const gdprDocsDir = resolve(docsRoot, 'docs/deployment/gdpr');
const subProcessorsPagePath = resolve(gdprDocsDir, 'sub-processors.mdx');
const noOutboundJsonPath = resolve(docsRoot, '__tests__/gdpr-no-outbound-packages.json');
const sidebarsPath = resolve(docsRoot, 'sidebars.ts');
const docusaurusConfigPath = resolve(docsRoot, 'docusaurus.config.ts');

const EXPECTED_GDPR_PAGES = [
  'index',
  'sub-processors',
  'hardening',
  'data-subject-requests',
  'retention',
  'backups-and-restore',
  'breach-response',
  'records-of-processing',
  'impact-assessment-notes',
  'tenant-offboarding',
];

/**
 * Expands root package.json workspaces for `apps/*` and `packages/*`.
 * Excludes `external/official-modules/*` per GDPR deployment docs spec.
 */
function discoverWorkspacePackages(rootDir) {
  const rootPkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'));
  const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  const discovered = new Set();

  for (const pattern of patterns) {
    if (pattern === 'apps/*') {
      const appsDir = resolve(rootDir, 'apps');
      if (!existsSync(appsDir)) continue;
      for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) discovered.add(`apps/${entry.name}`);
      }
    } else if (pattern === 'packages/*') {
      const packagesDir = resolve(rootDir, 'packages');
      if (!existsSync(packagesDir)) continue;
      for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) discovered.add(entry.name);
      }
    }
  }

  return discovered;
}

/**
 * Extracts backticked workspace package names from the first column of every table row
 * inside the "Outbound flows by workspace package" section of sub-processors.mdx.
 */
function extractTablePackages(markdown) {
  const startHeading = '## Outbound flows by workspace package';
  const endHeading = '## Packages with no outbound flow';
  const start = markdown.indexOf(startHeading);
  assert.ok(start >= 0, `sub-processors.mdx must contain "${startHeading}"`);
  const end = markdown.indexOf(endHeading, start + startHeading.length);
  assert.ok(end > start, `sub-processors.mdx must contain "${endHeading}" after "${startHeading}"`);

  const section = markdown.slice(start, end);
  const packages = new Set();

  for (const rawLine of section.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1);
    if (cells.length < 2) continue;
    const firstCell = cells[0].trim();
    // Skip table header and separator rows.
    if (/^[-:\s]+$/.test(firstCell) || firstCell === 'Package / module') continue;

    for (const match of firstCell.matchAll(/`([^`]+)`/g)) {
      packages.add(match[1].trim());
    }
  }

  return packages;
}

function validateSubprocessorInventory({ rootDir, subProcessorsPath, noOutboundPath }) {
  const workspaces = discoverWorkspacePackages(rootDir);
  assert.ok(workspaces.size > 0, 'discovered zero workspace packages — workspace walk is broken');

  const markdown = readFileSync(subProcessorsPath, 'utf8');
  const tablePackages = extractTablePackages(markdown);
  const noOutbound = JSON.parse(readFileSync(noOutboundPath, 'utf8'));
  const noOutboundNames = new Set(Object.keys(noOutbound));

  const errors = [];

  for (const pkg of [...workspaces].sort()) {
    const inTable = tablePackages.has(pkg);
    const inNoOutbound = noOutboundNames.has(pkg);
    if (!inTable && !inNoOutbound) {
      errors.push(`missing: "${pkg}" is in neither sub-processors.mdx nor gdpr-no-outbound-packages.json`);
    }
    if (inTable && inNoOutbound) {
      errors.push(`duplicate: "${pkg}" appears in both sub-processors.mdx and gdpr-no-outbound-packages.json`);
    }
  }

  for (const pkg of [...tablePackages].sort()) {
    if (!workspaces.has(pkg)) {
      errors.push(`stale table row: "${pkg}" in sub-processors.mdx does not exist in apps/* or packages/*`);
    }
  }

  for (const pkg of [...noOutboundNames].sort()) {
    if (!workspaces.has(pkg)) {
      errors.push(`stale JSON entry: "${pkg}" in gdpr-no-outbound-packages.json does not exist in apps/* or packages/*`);
    }
    const entry = noOutbound[pkg];
    if (!entry || typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
      errors.push(`empty reason: "${pkg}" in gdpr-no-outbound-packages.json must have a non-empty reason`);
    }
  }

  return errors;
}

function createFixtureWorkspace({ extraPackages = [], tableRows = [], noOutboundMap = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'om-gdpr-subprocessors-'));
  mkdirSync(join(dir, 'apps/docs'), { recursive: true });
  mkdirSync(join(dir, 'packages/core'), { recursive: true });
  for (const pkg of extraPackages) {
    mkdirSync(join(dir, 'packages', pkg), { recursive: true });
  }
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture', workspaces: ['apps/*', 'packages/*'] }, null, 2),
  );
  const rows = [
    '| `core` | outbound data | configured | disable | controller to verify |',
    ...tableRows,
  ].join('\n');
  const mdxPath = join(dir, 'sub-processors.mdx');
  writeFileSync(
    mdxPath,
    [
      '## Outbound flows by workspace package',
      '',
      '| Package / module | Data sent | Trigger / default | Disable or replace | Region & transfer note |',
      '|---|---|---|---|---|',
      rows,
      '',
      '## Packages with no outbound flow',
      '',
      '- `apps/docs`',
    ].join('\n'),
  );
  const jsonPath = join(dir, 'gdpr-no-outbound-packages.json');
  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        'apps/docs': { reason: 'Static docs site.' },
        ...noOutboundMap,
      },
      null,
      2,
    ),
  );
  return { dir, mdxPath, jsonPath };
}

test('TC-DOCS-GDPR-001: every workspace package is classified in sub-processors.mdx or gdpr-no-outbound-packages.json', () => {
  const errors = validateSubprocessorInventory({
    rootDir: repoRoot,
    subProcessorsPath: subProcessorsPagePath,
    noOutboundPath: noOutboundJsonPath,
  });

  assert.deepEqual(errors, [], `GDPR sub-processor inventory errors:\n${errors.join('\n')}`);
});

test('TC-DOCS-GDPR-001 fixtures: fails on missing, removed, duplicate, and empty-reason cases; passes on reasoned JSON entry', () => {
  // 1. Temporary package missing from both lists -> fails
  const missingFixture = createFixtureWorkspace({ extraPackages: ['temp-unclassified'] });
  try {
    const errors = validateSubprocessorInventory({
      rootDir: missingFixture.dir,
      subProcessorsPath: missingFixture.mdxPath,
      noOutboundPath: missingFixture.jsonPath,
    });
    assert.ok(
      errors.some((err) => err.includes('missing') && err.includes('temp-unclassified')),
      `expected missing-package error, got: ${JSON.stringify(errors)}`,
    );
  } finally {
    rmSync(missingFixture.dir, { recursive: true, force: true });
  }

  // 2. Table row naming a removed package -> fails
  const removedTableFixture = createFixtureWorkspace({
    tableRows: ['| `removed-pkg` | data | trigger | disable | note |'],
  });
  try {
    const errors = validateSubprocessorInventory({
      rootDir: removedTableFixture.dir,
      subProcessorsPath: removedTableFixture.mdxPath,
      noOutboundPath: removedTableFixture.jsonPath,
    });
    assert.ok(
      errors.some((err) => err.includes('stale table row') && err.includes('removed-pkg')),
      `expected stale-table-row error, got: ${JSON.stringify(errors)}`,
    );
  } finally {
    rmSync(removedTableFixture.dir, { recursive: true, force: true });
  }

  // 3. Package in both lists -> fails
  const duplicateFixture = createFixtureWorkspace({
    noOutboundMap: { core: { reason: 'Duplicate entry.' } },
  });
  try {
    const errors = validateSubprocessorInventory({
      rootDir: duplicateFixture.dir,
      subProcessorsPath: duplicateFixture.mdxPath,
      noOutboundPath: duplicateFixture.jsonPath,
    });
    assert.ok(
      errors.some((err) => err.includes('duplicate') && err.includes('core')),
      `expected duplicate-package error, got: ${JSON.stringify(errors)}`,
    );
  } finally {
    rmSync(duplicateFixture.dir, { recursive: true, force: true });
  }

  // 4. Empty reason in JSON -> fails
  const emptyReasonFixture = createFixtureWorkspace({
    extraPackages: ['temp-empty-reason'],
    noOutboundMap: { 'temp-empty-reason': { reason: '   ' } },
  });
  try {
    const errors = validateSubprocessorInventory({
      rootDir: emptyReasonFixture.dir,
      subProcessorsPath: emptyReasonFixture.mdxPath,
      noOutboundPath: emptyReasonFixture.jsonPath,
    });
    assert.ok(
      errors.some((err) => err.includes('empty reason') && err.includes('temp-empty-reason')),
      `expected empty-reason error, got: ${JSON.stringify(errors)}`,
    );
  } finally {
    rmSync(emptyReasonFixture.dir, { recursive: true, force: true });
  }

  // 5. Temporary package with a reasoned JSON entry -> passes
  const validFixture = createFixtureWorkspace({
    extraPackages: ['temp-reasoned'],
    noOutboundMap: { 'temp-reasoned': { reason: 'Pure local utility with no outbound calls.' } },
  });
  try {
    const errors = validateSubprocessorInventory({
      rootDir: validFixture.dir,
      subProcessorsPath: validFixture.mdxPath,
      noOutboundPath: validFixture.jsonPath,
    });
    assert.deepEqual(errors, [], `expected reasoned fixture to pass, got: ${JSON.stringify(errors)}`);
  } finally {
    rmSync(validFixture.dir, { recursive: true, force: true });
  }
});

test('TC-DOCS-GDPR-002: all GDPR deployment pages exist, carry non-legal-advice notice, appear in sidebars.ts, and preserve required anchor', () => {
  const sidebarContent = readFileSync(sidebarsPath, 'utf8');
  assert.match(sidebarContent, /label:\s*["']GDPR["']/, 'sidebars.ts must include a GDPR category under Deployment');

  for (const slug of EXPECTED_GDPR_PAGES) {
    const pagePath = resolve(gdprDocsDir, `${slug}.mdx`);
    assert.ok(existsSync(pagePath), `missing GDPR deployment page: deployment/gdpr/${slug}.mdx`);

    const content = readFileSync(pagePath, 'utf8');
    assert.match(
      content,
      /Not legal advice:/,
      `deployment/gdpr/${slug}.mdx must open with the not-legal-advice disclaimer`,
    );

    const docId = `deployment/gdpr/${slug}`;
    assert.ok(
      sidebarContent.includes(`"${docId}"`) || sidebarContent.includes(`'${docId}'`),
      `sidebars.ts must include "${docId}"`,
    );
  }

  const dpiaPage = readFileSync(resolve(gdprDocsDir, 'impact-assessment-notes.mdx'), 'utf8');
  assert.match(
    dpiaPage,
    /^## What the assistant sends to a model$/m,
    'impact-assessment-notes.mdx must keep the "## What the assistant sends to a model" heading (anchor #what-the-assistant-sends-to-a-model)',
  );

  const builtDpiaHtml = resolve(docsRoot, 'build/deployment/gdpr/impact-assessment-notes/index.html');
  if (existsSync(builtDpiaHtml)) {
    const html = readFileSync(builtDpiaHtml, 'utf8');
    assert.ok(
      html.includes('id="what-the-assistant-sends-to-a-model"'),
      'built impact-assessment-notes HTML must contain id="what-the-assistant-sends-to-a-model"',
    );
  }
});

test('TC-DOCS-GDPR-003: docusaurus.config.ts enforces onBrokenLinks throw so docs build validates all internal GDPR links', () => {
  const config = readFileSync(docusaurusConfigPath, 'utf8');
  assert.match(
    config,
    /onBrokenLinks:\s*['"]throw['"]/,
    'docusaurus.config.ts must keep onBrokenLinks: "throw"',
  );
});
