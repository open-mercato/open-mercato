import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const changelogOverride = fs.readFileSync(
  new URL('../../../../.ai/skills/om-auto-update-changelog/SKILL.md', import.meta.url),
  'utf8',
)

type TierManifest = {
  tiers?: Record<string, { skills?: string[] }>
}

test('the changelog override owns deterministic upgrade-window reconciliation', () => {
  assert.match(changelogOverride, /whose `<from>` equals the changelog release immediately below/)
  assert.match(changelogOverride, /Patch releases shipped from a `release\/vX\.Y\.x` line carry no upgrade window/)
  assert.match(changelogOverride, /semantic-version equality, not substring matching/)
  assert.match(changelogOverride, /More than one matching `## <from> → \.\.\.` heading, or a second heading already targeting/)
  assert.match(changelogOverride, /Stop before edits and report the conflicting headings/)
  assert.match(changelogOverride, /An already aligned heading is an idempotent no-op/)
  assert.match(changelogOverride, /upgrade-notes\/unreleased\/\*.md/)
  assert.match(changelogOverride, /upgrade-notes\/versions\/<from>-to-<version>\.md/)
})

test('the changelog override requires a dual-surface migration companion', () => {
  assert.match(changelogOverride, /\.ai\/skills\/<skill>\/SKILL\.md/)
  assert.match(
    changelogOverride,
    /packages\/create-app\/agentic\/shared\/ai\/skills\/<skill>\/SKILL\.md.*byte-identical/,
  )
  assert.match(changelogOverride, /\.ai\/skills\/tiers\.json.*under `migration`/)
  assert.match(
    changelogOverride,
    /packages\/create-app\/agentic\/shared\/ai\/skills\/tiers\.json.*under `migration`/,
  )
  assert.match(changelogOverride, /Automatic.*Detect and report.*No code action/s)
})

test('the changelog override keeps the companion usable without the framework repository', () => {
  assert.match(changelogOverride, /blob\/v<version>\/upgrade-notes\/versions\/<from>-to-<version>\.md/)
  assert.match(changelogOverride, /copies every SQL statement it tells an operator to run/)
})

test('the changelog override preserves dry-run and validation safety', () => {
  assert.match(changelogOverride, /With `--dry-run`/)
  assert.match(changelogOverride, /without editing any file or invoking `om-auto-create-pr`/)
  assert.match(changelogOverride, /bash scripts\/validate-skills-tiers\.sh/)
  assert.match(changelogOverride, /yarn workspace create-mercato-app test/)
})

type ChangelogRelease = { version: string; date: string }

// Release lines ship patches (`x.y.z`, z > 0) with generated notes and no upgrade window; only
// minor and major releases carry an `UPGRADE_NOTES.md` window and a companion skill.
function upgradeWindowReleases(changelog: string): ChangelogRelease[] {
  return Array.from(
    changelog.matchAll(/^# (\d+)\.(\d+)\.(\d+) \((\d{4}-\d{2}-\d{2})\)$/gm),
    (match) => ({ version: `${match[1]}.${match[2]}.${match[3]}`, date: match[4], patch: Number(match[3]) }),
  )
    .filter((release) => release.patch === 0)
    .map(({ version, date }) => ({ version, date }))
}

test('patch releases from a release line need no upgrade window', () => {
  const changelog = [
    '# 0.10.0 (2026-11-20)', '', '- New.', '',
    '# 0.9.2 (2026-11-02)', '', '- Fix.', '',
    '# 0.9.1 (2026-10-22)', '', '- Fix.', '',
    '# 0.9.0 (2026-10-09)', '', '- Minor.', '',
  ].join('\n')
  assert.deepEqual(upgradeWindowReleases(changelog).map((release) => release.version), ['0.10.0', '0.9.0'])
  assert.deepEqual(upgradeWindowReleases('# 0.9.1 (2026-10-22)\n\n# 0.9.0 (2026-10-09)\n\n# 0.8.0 (2026-09-18)\n')[0], {
    version: '0.9.0',
    date: '2026-10-09',
  })
})

test('the latest changelog upgrade window ships one aligned companion in both agent surfaces', () => {
  const changelog = fs.readFileSync(new URL('../../../../CHANGELOG.md', import.meta.url), 'utf8')
  const changelogReleases = upgradeWindowReleases(changelog)
  const currentRelease = changelogReleases[0]
  const previousRelease = changelogReleases[1]
  assert.ok(currentRelease, 'CHANGELOG.md must have a current release heading')
  assert.ok(previousRelease, 'CHANGELOG.md must have a previous release heading')

  const versionFileName = `${previousRelease.version}-to-${currentRelease.version}.md`
  const upgradeNotes = fs.readFileSync(
    new URL(`../../../../upgrade-notes/versions/${versionFileName}`, import.meta.url),
    'utf8',
  )
  const upgradeWindows = Array.from(
    upgradeNotes.matchAll(/^## (\d+\.\d+\.\d+) → (\d+\.\d+\.\d+) \(([^)]+)\)$/gm),
    (match) => ({ fromVersion: match[1], toVersion: match[2], releaseMarker: match[3] }),
  )
  const matchingWindows = upgradeWindows.filter(
    (window) => window.fromVersion === previousRelease.version,
  )
  assert.equal(
    matchingWindows.length,
    1,
    `expected one upgrade window starting at ${previousRelease.version} in ${versionFileName}`,
  )
  const matchingWindow = matchingWindows[0]
  assert.ok(matchingWindow, 'matching upgrade window must be present')
  assert.equal(matchingWindow.toVersion, currentRelease.version)
  assert.equal(matchingWindow.releaseMarker, currentRelease.date)

  const rootIndex = fs.readFileSync(new URL('../../../../UPGRADE_NOTES.md', import.meta.url), 'utf8')
  assert.ok(rootIndex.includes(versionFileName), `UPGRADE_NOTES.md index must link to ${versionFileName}`)

  const skillName = `om-auto-upgrade-${matchingWindow.fromVersion}-to-${matchingWindow.toVersion}`
  const monorepoSkill = fs.readFileSync(
    new URL(`../../../../.ai/skills/${skillName}/SKILL.md`, import.meta.url),
    'utf8',
  )
  const standaloneSkill = fs.readFileSync(
    new URL(`../../agentic/shared/ai/skills/${skillName}/SKILL.md`, import.meta.url),
    'utf8',
  )
  assert.equal(standaloneSkill, monorepoSkill, `${skillName} must stay byte-identical`)
  assert.match(monorepoSkill, new RegExp(`^name: ${skillName}$`, 'm'))

  // Standalone apps receive the skill but not `upgrade-notes/`, so the skill has to say where the
  // notes are and carry the SQL it tells an operator to run.
  const versionedNotesUrl = `https://github.com/open-mercato/open-mercato/blob/v${matchingWindow.toVersion}/upgrade-notes/versions/${versionFileName}`
  assert.ok(monorepoSkill.includes(versionedNotesUrl), `${skillName} must link to ${versionedNotesUrl}`)
  assert.doesNotMatch(monorepoSkill, /\bdocumented (?:\w+ )?SQL\b/i, `${skillName} must include the SQL it refers to`)
  for (const block of monorepoSkill.match(/^```sql\n[\s\S]*?^```$/gm) ?? []) {
    assert.ok(upgradeNotes.includes(block), `${skillName} SQL must match ${versionFileName}:\n${block}`)
  }

  const monorepoManifest = JSON.parse(
    fs.readFileSync(new URL('../../../../.ai/skills/tiers.json', import.meta.url), 'utf8'),
  ) as TierManifest
  const standaloneManifest = JSON.parse(
    fs.readFileSync(new URL('../../agentic/shared/ai/skills/tiers.json', import.meta.url), 'utf8'),
  ) as TierManifest
  assert.ok(monorepoManifest.tiers?.migration?.skills?.includes(skillName))
  assert.ok(standaloneManifest.tiers?.migration?.skills?.includes(skillName))
})
