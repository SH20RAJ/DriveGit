import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCommit, diffRepository, initRepository, listLog, restorePaths, showCommit, stagePaths, statusRepository, verifyRepository } from '../src/core.js';

const roots: string[] = [];
async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'drivegit-test-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('local snapshot engine', () => {
  it('initializes, stages, commits, and reports a clean working tree', async () => {
    const root = await fixture();
    await writeFile(path.join(root, 'notes.txt'), 'first version\n');
    await initRepository(root);
    expect((await statusRepository(root)).untracked).toContain('notes.txt');
    await stagePaths(root, [], true);
    const commit = await createCommit(root, 'Initial notes');
    expect(commit.commit.message).toBe('Initial notes');
    expect((await statusRepository(root)).staged).toHaveLength(0);
    expect((await statusRepository(root)).unstaged).toHaveLength(0);
    expect((await statusRepository(root)).untracked).toHaveLength(0);
    expect((await listLog(root))).toHaveLength(1);
  });

  it('keeps a previous version and restores a file from a commit', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'draft.txt'), 'version one\n');
    await stagePaths(root, ['draft.txt']);
    const first = await createCommit(root, 'Save version one');
    await writeFile(path.join(root, 'draft.txt'), 'version two\n');
    await stagePaths(root, ['draft.txt']);
    await createCommit(root, 'Save version two');
    const result = await restorePaths(root, first.id, ['draft.txt']);
    expect(result.restored).toContain('draft.txt');
    expect(await readFile(path.join(root, 'draft.txt'), 'utf8')).toBe('version one\n');
    expect((await listLog(root))).toHaveLength(2);
  });

  it('refuses to overwrite dirty working files without --force', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'draft.txt'), 'committed\n');
    await stagePaths(root, ['draft.txt']);
    const commit = await createCommit(root, 'Save draft');
    await writeFile(path.join(root, 'draft.txt'), 'local unsaved edits\n');
    await expect(restorePaths(root, commit.id, ['draft.txt'])).rejects.toThrow('Refusing to overwrite local changes');
    await restorePaths(root, commit.id, ['draft.txt'], true);
    expect(await readFile(path.join(root, 'draft.txt'), 'utf8')).toBe('committed\n');
  });

  it('detects staged and unstaged changes separately', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'a.txt'), 'one\n');
    await stagePaths(root, ['a.txt']);
    await createCommit(root, 'First');
    await writeFile(path.join(root, 'a.txt'), 'two\n');
    await stagePaths(root, ['a.txt']);
    await writeFile(path.join(root, 'a.txt'), 'three\n');
    const status = await statusRepository(root);
    expect(status.staged.some((item) => item.path === 'a.txt')).toBe(true);
    expect(status.unstaged.some((item) => item.path === 'a.txt')).toBe(true);
    expect(await diffRepository(root)).toContain('+three');
  });

  it('stages tracked deletions with add -A', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'remove-me.txt'), 'tracked\\n');
    await stagePaths(root, ['remove-me.txt']);
    await createCommit(root, 'Track file');
    await rm(path.join(root, 'remove-me.txt'));
    const result = await stagePaths(root, [], true);
    expect(result.removed).toBe(1);
    expect((await statusRepository(root)).staged).toEqual([{ path: 'remove-me.txt', kind: 'deleted' }]);
  });

  it('verifies reachable objects and detects corrupted blobs', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'notes.txt'), 'integrity matters\\n');
    await stagePaths(root, ['notes.txt']);
    const commit = await createCommit(root, 'Integrity fixture');
    expect(await verifyRepository(root)).toEqual({ commits: 1, trees: 1, blobs: 1 });
    const tree = JSON.parse(await readFile(path.join(root, '.drivegit', 'objects', 'trees', commit.commit.tree + '.json'), 'utf8')) as Record<string, { hash: string }>;
    await writeFile(path.join(root, '.drivegit', 'objects', 'blobs', tree['notes.txt']!.hash), 'tampered');
    await expect(verifyRepository(root)).rejects.toThrow('Blob integrity check failed');
  });

  it('refuses to restore through a symlinked parent directory', async () => {
    const root = await fixture();
    const outside = await mkdtemp(path.join(os.tmpdir(), 'drivegit-outside-'));
    roots.push(outside);
    await initRepository(root);
    await mkdir(path.join(root, 'linkdir'), { recursive: true });
    await writeFile(path.join(root, 'linkdir', 'file.txt'), 'inside repository\\n');
    await stagePaths(root, ['linkdir']);
    const commit = await createCommit(root, 'Track nested file');
    await rm(path.join(root, 'linkdir'), { recursive: true, force: true });
    await symlink(outside, path.join(root, 'linkdir'));
    await expect(restorePaths(root, commit.id, ['linkdir'])).rejects.toThrow('symlinked directory');
  });

  it('resolves abbreviated commit IDs to their full object IDs', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'notes.txt'), 'short revisions work\n');
    await stagePaths(root, ['notes.txt']);
    const commit = await createCommit(root, 'Short revision fixture');

    expect((await showCommit(root, commit.id.slice(0, 8))).id).toBe(commit.id);
  });

  it('rejects malformed commit metadata even when its object hash matches', async () => {
    const root = await fixture();
    await initRepository(root);
    const malformed = {
      formatVersion: 1,
      tree: '../outside-tree',
      parents: [],
      author: { name: 'Test User', email: 'test@example.com' },
      timestamp: new Date().toISOString(),
      message: 'Malformed tree reference'
    };
    const serialized = JSON.stringify(malformed);
    const id = createHash('sha256').update(serialized).digest('hex');
    await writeFile(path.join(root, '.drivegit', 'objects', 'commits', id + '.json'), serialized);
    await writeFile(path.join(root, '.drivegit', 'refs', 'heads', 'main'), id + '\n');

    await expect(listLog(root)).rejects.toThrow('Invalid commit metadata: tree must be a SHA-256 ID.');
  });

  it('does not resolve revisions through paths outside refs/heads', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'notes.txt'), 'revision path safety\n');
    await stagePaths(root, ['notes.txt']);
    const commit = await createCommit(root, 'Revision path fixture');

    await writeFile(path.join(root, 'outside-ref'), commit.id + '\n');
    await expect(showCommit(root, '../../../outside-ref')).rejects.toThrow('Unknown revision');
  });

  it('rejects a path-traversing symbolic HEAD before commit can write outside refs', async () => {
    const root = await fixture();
    await initRepository(root);
    await writeFile(path.join(root, 'notes.txt'), 'staged content\n');
    await stagePaths(root, ['notes.txt']);

    const sentinel = path.join(root, 'outside-ref');
    await writeFile(sentinel, 'leave this file untouched\n');
    await writeFile(path.join(root, '.drivegit', 'HEAD'), 'ref: refs/heads/../../../outside-ref\n');

    await expect(createCommit(root, 'Must not escape refs')).rejects.toThrow('Invalid HEAD reference');
    expect(await readFile(sentinel, 'utf8')).toBe('leave this file untouched\n');
  });

  it('does not follow symlinks or stage ignored paths', async () => {
    const root = await fixture();
    await initRepository(root);
    await mkdir(path.join(root, 'cache'), { recursive: true });
    await writeFile(path.join(root, '.drivegitignore'), 'cache/\n');
    await writeFile(path.join(root, 'cache', 'ignored.txt'), 'ignored');
    await writeFile(path.join(root, 'target.txt'), 'target');
    await symlink('target.txt', path.join(root, 'alias.txt'));
    await stagePaths(root, [], true);
    const status = await statusRepository(root);
    expect(status.untracked).not.toContain('cache/ignored.txt');
    expect(status.untracked).not.toContain('alias.txt');
  });
});
