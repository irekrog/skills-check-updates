import { stat } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveStatus, readVersion, type SkillReport, type SkillStatus } from './check-skill.ts';
import { folderHash, gitBlobSha, isLockHashOf, lockHash, type SkillFile } from './hash.ts';
import { readSkillDir } from './local-files.ts';
import { holdsUpdate } from './scan.ts';
import { diffFiles, isInstalledByCli, toSignature, treeSignatures } from './skill-files.ts';
import { sanitizeName } from './skill-name.ts';

import type { LockEntry } from './lock.ts';
import type { ScanUpdate } from './scan.ts';

type LocalCheckInput = {
  cwd: string;
  name: string;
  entry: LockEntry;
  localFiles: SkillFile[] | null;
  withDetails?: boolean;
  withMerge?: boolean;
  scanUpdate?: ScanUpdate;
  lockVersion?: number;
};

const SKILL_FILE = 'SKILL.md';
// Note: the statuses where an update installs a new version from the source folder.
const SCANNABLE: SkillStatus[] = ['outdated', 'conflict'];
const LOCAL_PATH = /^(?:\.{1,2}(?:[/\\]|$)|[A-Za-z]:[/\\])/;

const isFile = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

// Why: the installer resolves a local `source` against the project folder and records
// no skillPath for it, so the skill sits in a folder named after it or is the source itself.
export const findLocalSkillFolder = async (root: string, name: string, skillPath?: string): Promise<string | null> => {
  const candidates = [
    ...(skillPath ? [join(root, posix.dirname(skillPath))] : []),
    join(root, sanitizeName(name)),
    ...(sanitizeName(name) === name ? [] : [join(root, name)]),
    root,
  ];
  for (const folder of candidates) {
    if (await isFile(join(folder, SKILL_FILE))) return folder;
  }
  return null;
};

// Why: the installer only treats a source as a local path when it starts with `./`,
// `../`, `/` or a drive letter - anything else would be read as a GitHub shorthand.
export const buildLocalInstallSource = (source: string): string => {
  if (/[\x00-\x1f\x7f-\x9f]/.test(source)) throw new Error('unsupported local source: contains control characters');
  return isAbsolute(source) || LOCAL_PATH.test(source) ? source : `./${source}`;
};

const toShas = (files: SkillFile[]) => files.map((file) => ({ path: file.path, sha: gitBlobSha(file.content) }));

export const checkLocalSkill = async ({
  cwd,
  name,
  entry,
  localFiles,
  withDetails = false,
  withMerge = false,
  scanUpdate,
  lockVersion,
}: LocalCheckInput): Promise<SkillReport> => {
  const root = resolve(cwd, entry.source);
  // Why: the installer records no skillPath for local sources, so a missing one is not stale.
  const hasStalePath = false;
  const folder = await findLocalSkillFolder(root, name, entry.skillPath);
  const sourceFiles = folder ? await readSkillDir(folder) : null;
  if (!folder || !sourceFiles) {
    const message = `source folder not found: ${root}`;
    return { name, status: 'not-found', installSource: null, url: pathToFileURL(root).href, hasStalePath, message };
  }

  const installSource = buildLocalInstallSource(entry.source);
  const url = pathToFileURL(folder).href;
  if (!localFiles) return { name, status: 'not-installed', installSource, url, hasStalePath };

  const sourceShas = toShas(sourceFiles);
  const localShas = toShas(localFiles);
  const matchesSource = treeSignatures(sourceShas).includes(toSignature(localShas));
  const isSourceChanged = !isLockHashOf(entry.computedHash, sourceFiles);
  const skippedSourceFiles = sourceFiles.filter((file) => !isInstalledByCli(file.path));
  const isLockClean =
    isLockHashOf(entry.computedHash, localFiles) ||
    folderHash([...localFiles, ...skippedSourceFiles]) === entry.computedHash;

  const status = resolveStatus(matchesSource, matchesSource || isLockClean, isSourceChanged);
  const latestHash = lockHash(lockVersion, sourceFiles);
  const report: SkillReport = { name, status, installSource, url, hasStalePath, latestHash };
  if (withMerge && status === 'conflict') {
    report.merge = { status: 'unavailable', reason: 'a local source keeps no earlier versions to merge from' };
  }
  const installedSourceFiles = sourceFiles.filter((file) => isInstalledByCli(file.path));
  if (scanUpdate && SCANNABLE.includes(status)) {
    report.scan = await scanUpdate(localFiles, installedSourceFiles);
    if (holdsUpdate(report.scan)) report.heldByScan = true;
  }
  if (!withDetails) return report;

  return {
    ...report,
    details: {
      installed: { hash: entry.computedHash, version: readVersion(localFiles, SKILL_FILE) },
      latest: { hash: latestHash, version: readVersion(sourceFiles, SKILL_FILE) },
      commitsBehind: null,
      changedFiles: diffFiles(localShas, sourceShas),
      compareUrl: null,
    },
  };
};
