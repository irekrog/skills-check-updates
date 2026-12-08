import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { checkSkills } from './check.ts';
import { folderHash, folderHashV2, type SkillFile } from './hash.ts';
import { readInstalledSkill } from './local-files.ts';
import { buildLocalInstallSource, checkLocalSkill } from './local-source.ts';
import { createProject, file, writeSkillFiles } from './test-helpers.ts';
import { isUpgradeTarget } from './upgrade.ts';

import type { GitHubClient } from './github.ts';
import type { LockEntry } from './lock.ts';
import type { TestContext } from 'node:test';

const v1 = [file('SKILL.md', '---\nname: demo\nmetadata:\n  version: 1.0.0\n---\nv1'), file('references/a.md', 'a')];
const v2 = [file('SKILL.md', '---\nname: demo\nmetadata:\n  version: 2.0.0\n---\nv2'), file('references/a.md', 'a')];
const edited = [file('SKILL.md', '---\nname: demo\nmetadata:\n  version: 1.0.0\n---\nv1 with local edits'), file('references/a.md', 'a')];

const SOURCE = 'vendor/pkg/skills';

const lockedAt = (files: SkillFile[], overrides: Partial<LockEntry> = {}): LockEntry => ({
  source: SOURCE,
  sourceType: 'local',
  computedHash: folderHashV2(files),
  ...overrides,
});

type Setup = {
  source?: SkillFile[] | null;
  local?: SkillFile[] | null;
  sourceFolder?: string;
};

const setup = async (t: TestContext, { source = v1, local = v1, sourceFolder = `${SOURCE}/demo` }: Setup = {}) => {
  const cwd = await createProject(t);
  if (source) await writeSkillFiles(cwd, sourceFolder, source);
  if (local) await writeSkillFiles(cwd, '.agents/skills/demo', local);
  return cwd;
};

const check = async (cwd: string, entry: LockEntry, options: { withDetails?: boolean; withMerge?: boolean; lockVersion?: number } = {}) =>
  checkLocalSkill({
    cwd,
    name: 'demo',
    entry,
    localFiles: await readInstalledSkill(cwd, 'demo'),
    lockVersion: 2,
    ...options,
  });

describe('checkLocalSkill', () => {
  it('should report up-to-date when the installed copy matches the source folder', async (t) => {
    const cwd = await setup(t);
    const report = await check(cwd, lockedAt(v1));

    assert.equal(report.status, 'up-to-date');
    assert.equal(report.installSource, `./${SOURCE}`);
    assert.equal(report.url, pathToFileURL(join(cwd, SOURCE, 'demo')).href);
    assert.equal(report.hasStalePath, false);
    assert.equal(isUpgradeTarget(report, true), false);
  });

  it('should report outdated when the source folder changed since install', async (t) => {
    const cwd = await setup(t, { source: v2 });
    const report = await check(cwd, lockedAt(v1));

    assert.equal(report.status, 'outdated');
    assert.equal(report.latestHash, folderHashV2(v2));
    assert.equal(isUpgradeTarget(report, false), true);
  });

  it('should record the legacy hash as the expected one for a version 1 lock', async (t) => {
    const cwd = await setup(t, { source: v2 });
    const report = await check(cwd, lockedAt(v1, { computedHash: folderHash(v1) }), { lockVersion: 1 });

    assert.equal(report.status, 'outdated');
    assert.equal(report.latestHash, folderHash(v2));
  });

  it('should report modified when only the installed copy changed', async (t) => {
    const cwd = await setup(t, { local: edited });

    assert.equal((await check(cwd, lockedAt(v1))).status, 'modified');
  });

  it('should report conflict without a merge plan when both sides changed', async (t) => {
    const cwd = await setup(t, { source: v2, local: edited });
    const report = await check(cwd, lockedAt(v1), { withMerge: true });

    assert.equal(report.status, 'conflict');
    assert.equal(report.merge?.status, 'unavailable');
    assert.equal(isUpgradeTarget(report, false), true);
  });

  it('should report not-installed when there is no installed copy', async (t) => {
    const cwd = await setup(t, { local: null });
    const report = await check(cwd, lockedAt(v1));

    assert.equal(report.status, 'not-installed');
    assert.equal(report.installSource, `./${SOURCE}`);
  });

  it('should report not-found without an install source when the source folder is gone', async (t) => {
    const cwd = await setup(t, { source: null });
    const report = await check(cwd, lockedAt(v1));

    assert.equal(report.status, 'not-found');
    assert.equal(report.installSource, null);
    assert.equal(report.message, `source folder not found: ${join(cwd, SOURCE)}`);
    assert.equal(isUpgradeTarget(report, true), false);
  });

  it('should find a skill that is the source folder itself', async (t) => {
    const cwd = await setup(t, { source: v2, sourceFolder: SOURCE });

    assert.equal((await check(cwd, lockedAt(v1))).status, 'outdated');
  });

  it('should prefer the folder of a locked skillPath', async (t) => {
    const cwd = await setup(t);
    await writeSkillFiles(cwd, `${SOURCE}/nested/custom`, v2);

    assert.equal((await check(cwd, lockedAt(v1, { skillPath: 'nested/custom/SKILL.md' }))).status, 'outdated');
  });

  it('should not treat metadata.json the installer skips as a change', async (t) => {
    const metadata = file('metadata.json', '{}');
    const cwd = await setup(t, { source: [...v1, metadata] });

    assert.equal((await check(cwd, lockedAt([...v1, metadata], { computedHash: folderHash([...v1, metadata]) }))).status, 'up-to-date');
  });

  it('should describe versions and changed files without commit history', async (t) => {
    const cwd = await setup(t, { source: [...v2, file('references/b.md', 'b')] });
    const report = await check(cwd, lockedAt(v1), { withDetails: true });

    assert.equal(report.details?.installed.version, '1.0.0');
    assert.equal(report.details?.latest.version, '2.0.0');
    assert.equal(report.details?.installed.commit, undefined);
    assert.equal(report.details?.commitsBehind, null);
    assert.deepEqual(report.details?.changedFiles, [
      { path: 'references/b.md', change: 'added' },
      { path: 'SKILL.md', change: 'modified' },
    ]);
  });
});

describe('buildLocalInstallSource', () => {
  it('should keep paths the installer already reads as local', () => {
    for (const source of ['./skills', '../../.nvm/lib/node_modules/@scope/pkg/skills', '/opt/skills', '.', '..', 'C:\\skills']) {
      assert.equal(buildLocalInstallSource(source), source);
    }
  });

  it('should prefix a bare relative path so the installer does not read it as owner/repo', () => {
    assert.equal(buildLocalInstallSource('acme/skills'), './acme/skills');
  });

  it('should reject control characters', () => {
    assert.throws(() => buildLocalInstallSource('./skills\n--global'), /control characters/);
  });
});

describe('checkSkills with local sources', () => {
  it('should check local sources without calling GitHub', async (t) => {
    const cwd = await setup(t, { source: v2 });
    const requests: string[] = [];
    const client: GitHubClient = {
      fetchTree: async (repo) => { requests.push(repo); return []; },
      fetchFile: async (repo) => { requests.push(repo); return Buffer.from(''); },
      fetchCommits: async (repo) => { requests.push(repo); return []; },
      fetchFolderTree: async (repo) => { requests.push(repo); return []; },
    };
    const [report] = await checkSkills({ cwd, lock: { version: 2, skills: { demo: lockedAt(v1) } }, names: ['demo'], client, minAge: 86_400_000 });

    assert.equal(report?.status, 'outdated');
    assert.equal(report?.heldUntil, undefined);
    assert.deepEqual(requests, []);
  });
});
