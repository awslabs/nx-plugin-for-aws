/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'fs';
import { FsTree, flushChanges, type Tree } from 'nx/src/generators/tree';
import * as os from 'os';
import * as path from 'path';
import {
  getGitIncludedFiles,
  isWithinGitRepo,
  updateGitIgnore,
} from './git.js';
import { ignoreRuntimeConfig } from './shared-constructs.js';
import { createTreeUsingTsSolutionSetup } from './test.js';
import { initTestGitRepo, runGit, useIsolatedGitEnv } from './test-git.js';

describe('git utils', () => {
  describe('getGitIncludedFiles', () => {
    let tmpDir: string;
    let tree: FsTree;

    useIsolatedGitEnv();

    beforeEach(() => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'test-dir'));
      tree = new FsTree(tmpDir, false);
      initTestGitRepo(tmpDir);
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should get all git included files', () => {
      tree.write('.gitignore', `*.txt`);
      tree.write('committed.ts', "const foo = 'bar';");
      tree.write('committed-but-will-be-deleted.ts', 'const x = 1;');

      flushChanges(tree.root, tree.listChanges());

      runGit(['add', '.'], tmpDir);
      runGit(['commit', '-m', 'test', '--no-verify'], tmpDir);

      tree.write('new-and-not-committed.ts', "const bar = 'baz';");
      tree.write('ignored.txt', 'should not be included');
      tree.delete('committed-but-will-be-deleted.ts');

      flushChanges(tree.root, tree.listChanges());

      const includedFiles = getGitIncludedFiles(tree);

      expect(includedFiles).toContain('committed.ts');
      expect(includedFiles).toContain('new-and-not-committed.ts');
      expect(includedFiles).not.toContain('ignored.txt');
      expect(includedFiles).not.toContain('committed-but-will-be-deleted.ts');
    });

    it('should include tracked files with Unicode filenames', () => {
      runGit(['config', 'core.quotePath', 'true'], tmpDir);
      tree.write('tracked-日本語.ts', "const foo = 'bar';");

      flushChanges(tree.root, tree.listChanges());

      runGit(['add', '.'], tmpDir);
      runGit(['commit', '-m', 'test', '--no-verify'], tmpDir);

      const includedFiles = getGitIncludedFiles(tree);

      expect(includedFiles).toContain('tracked-日本語.ts');
    });

    it('should include untracked files with Unicode filenames', () => {
      runGit(['config', 'core.quotePath', 'true'], tmpDir);
      tree.write('untracked-中文.ts', "const bar = 'baz';");

      flushChanges(tree.root, tree.listChanges());

      const includedFiles = getGitIncludedFiles(tree);

      expect(includedFiles).toContain('untracked-中文.ts');
    });
  });

  describe('updateGitIgnore', () => {
    let tree: Tree;

    beforeEach(() => {
      tree = createTreeUsingTsSolutionSetup();
    });

    it('should create new .gitignore file if it does not exist', () => {
      updateGitIgnore(tree, '.', (patterns) => {
        expect(patterns).toEqual([]);
        return ['*.log', 'node_modules/'];
      });

      const content = tree.read('.gitignore', 'utf-8');
      expect(content).toBe('*.log\nnode_modules/');
    });

    it('should update existing .gitignore file', () => {
      tree.write('.gitignore', '*.log\nnode_modules/');

      updateGitIgnore(tree, '.', (patterns) => {
        expect(patterns).toEqual(['*.log', 'node_modules/']);
        return [...patterns, 'dist/'];
      });

      const content = tree.read('.gitignore', 'utf-8');
      expect(content).toBe('*.log\nnode_modules/\ndist/');
    });

    it('should ensure patterns are unique', () => {
      tree.write('.gitignore', '*.log\nnode_modules/');

      updateGitIgnore(tree, '.', (patterns) => {
        return [...patterns, '*.log', 'dist/', 'dist/'];
      });

      const content = tree.read('.gitignore', 'utf-8');
      expect(content).toBe('*.log\nnode_modules/\ndist/');
    });

    it('should support nested directory paths', () => {
      updateGitIgnore(tree, 'nested/dir', (patterns) => {
        expect(patterns).toEqual([]);
        return ['*.log'];
      });

      const content = tree.read('nested/dir/.gitignore', 'utf-8');
      expect(content).toBe('*.log');
    });

    it('should not pass the trailing newline to the update as a blank pattern', () => {
      tree.write('.gitignore', '*.log\nnode_modules/\n');

      updateGitIgnore(tree, '.', (patterns) => {
        expect(patterns).toEqual(['*.log', 'node_modules/']);
        return patterns;
      });
    });

    it('should keep the trailing newline when adding a pattern', () => {
      tree.write('.gitignore', '*.log\n\nnode_modules/\n');

      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'dist/']);

      expect(tree.read('.gitignore', 'utf-8')).toBe(
        '*.log\n\nnode_modules/\ndist/\n',
      );
    });

    // The shape Nx's vitest-5 migration leaves: a blank line earlier in the
    // file, a newline-terminated `.vitest` last line, and the pattern this
    // plugin manages already present.
    it('should leave the file untouched when the pattern is already there', () => {
      const content = 'node_modules\n\n# Grit\n.grit\n\n.vitest\n';
      tree.write('.gitignore', content);

      updateGitIgnore(tree, '.', (patterns) => [...patterns, '.grit']);
      updateGitIgnore(tree, '.', (patterns) => [...patterns, '.grit']);

      expect(tree.read('.gitignore', 'utf-8')).toBe(content);
    });

    it('should keep every blank line when adding a pattern', () => {
      tree.write('.gitignore', 'node_modules\n\n# Grit\n.grit\n\n.vitest\n');

      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'dist/']);

      expect(tree.read('.gitignore', 'utf-8')).toBe(
        'node_modules\n\n# Grit\n.grit\n\n.vitest\ndist/\n',
      );
    });

    // The order the react-website generator writes the root .gitignore in:
    // Nx's vitest entries, `.grit` from `ensureGritDir`, `runtime-config.json`
    // from the shared constructs, then `.grit` again from a later GritQL edit.
    it('should not add blank lines across the generator sequence', () => {
      tree.write(
        '.gitignore',
        'vite.config.*.timestamp*\nvitest.config.*.timestamp*\n.vitest\n',
      );

      updateGitIgnore(tree, '.', (patterns) => [...patterns, '.grit']);
      ignoreRuntimeConfig(tree);
      updateGitIgnore(tree, '.', (patterns) => [...patterns, '.grit']);
      ignoreRuntimeConfig(tree);

      expect(tree.read('.gitignore', 'utf-8')).toBe(
        'vite.config.*.timestamp*\nvitest.config.*.timestamp*\n.vitest\n.grit\nruntime-config.json\n',
      );
    });

    it('should not ignore runtime-config.json twice', () => {
      tree.write('.gitignore', 'node_modules\n**/runtime-config.json\n');

      ignoreRuntimeConfig(tree);

      expect(tree.read('.gitignore', 'utf-8')).toBe(
        'node_modules\n**/runtime-config.json\n',
      );
    });

    it('should not duplicate entries when .gitignore uses CRLF', () => {
      const content = 'node_modules\r\n.terraform\r\n';
      tree.write('.gitignore', content);

      updateGitIgnore(tree, '.', (patterns) => {
        expect(patterns).toEqual(['node_modules', '.terraform']);
        return [...patterns, '.terraform'];
      });
      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'node_modules']);

      expect(tree.read('.gitignore', 'utf-8')).toBe(content);
    });

    it('should preserve CRLF and blank lines when adding a pattern', () => {
      tree.write('.gitignore', '*.log\r\n\r\nnode_modules/\r\n');

      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'dist/']);

      expect(tree.read('.gitignore', 'utf-8')).toBe(
        '*.log\r\n\r\nnode_modules/\r\ndist/\r\n',
      );
    });

    it('should preserve CRLF without a trailing newline', () => {
      const content = '*.log\r\nnode_modules/';
      tree.write('.gitignore', content);

      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'node_modules/']);
      expect(tree.read('.gitignore', 'utf-8')).toBe(content);

      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'dist/']);
      expect(tree.read('.gitignore', 'utf-8')).toBe(
        '*.log\r\nnode_modules/\r\ndist/',
      );
    });

    it('should handle an empty string .gitignore file', () => {
      tree.write('.gitignore', '');
      updateGitIgnore(tree, '.', (patterns) => patterns);
      expect(tree.read('.gitignore', 'utf-8')).toBe('');

      // Pre-existing behaviour: splitting '' yields [''], so appending produces
      // a leading blank line (which git ignores).
      updateGitIgnore(tree, '.', (patterns) => [...patterns, '.terraform']);
      expect(tree.read('.gitignore', 'utf-8')).toBe('\n.terraform');
    });

    it('should handle a CRLF-only .gitignore file', () => {
      tree.write('.gitignore', '\r\n');
      updateGitIgnore(tree, '.', (patterns) => patterns);
      expect(tree.read('.gitignore', 'utf-8')).toBe('\r\n');

      updateGitIgnore(tree, '.', (patterns) => [...patterns, '.terraform']);
      expect(tree.read('.gitignore', 'utf-8')).toBe('\r\n.terraform\r\n');
    });

    it('should handle mixed line endings without duplicating', () => {
      const content = 'node_modules\r\n.terraform\n';
      tree.write('.gitignore', content);

      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'node_modules']);
      expect(tree.read('.gitignore', 'utf-8')).toBe(content);

      updateGitIgnore(tree, '.', (patterns) => [...patterns, 'dist/']);
      expect(tree.read('.gitignore', 'utf-8')).toBe(
        'node_modules\r\n.terraform\r\ndist/\r\n',
      );
    });

    it('should preserve CRLF when removing a pattern', () => {
      tree.write('.gitignore', 'dist/\r\n.cache\r\n');

      updateGitIgnore(tree, '.', (patterns) =>
        patterns.filter((pattern) => pattern !== 'dist/'),
      );

      expect(tree.read('.gitignore', 'utf-8')).toBe('.cache\r\n');
    });

    it('should preserve CRLF in ignoreRuntimeConfig', () => {
      const existing = 'node_modules\r\n**/runtime-config.json\r\n';
      tree.write('.gitignore', existing);
      ignoreRuntimeConfig(tree);
      expect(tree.read('.gitignore', 'utf-8')).toBe(existing);

      tree.write('.gitignore', 'node_modules\r\n');
      ignoreRuntimeConfig(tree);
      expect(tree.read('.gitignore', 'utf-8')).toBe(
        'node_modules\r\nruntime-config.json\r\n',
      );
    });
  });

  describe('isWithinGitRepo', () => {
    let tmpDir: string;
    let tree: FsTree;

    useIsolatedGitEnv();

    beforeEach(() => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'test-git-repo'));
      tree = new FsTree(tmpDir, false);
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should return true when .git directory exists in tree root', () => {
      // Create a .git directory
      tree.write('.git/config', '[core]\n\trepositoryformatversion = 0');
      flushChanges(tree.root, tree.listChanges());

      const result = isWithinGitRepo(tree);

      expect(result).toBe(true);
    });

    it('should return true when inside a git repository (without .git in root)', () => {
      // Initialize git repo
      initTestGitRepo(tmpDir);

      // Create a subdirectory tree that doesn't have .git but is within the repo
      const subDir = path.join(tmpDir, 'subdir');
      const subTree = new FsTree(subDir, false);
      subTree.write('test.txt', 'test content');
      flushChanges(subTree.root, subTree.listChanges());

      const result = isWithinGitRepo(subTree);

      expect(result).toBe(true);
    });

    it('should return false when not in a git repository', () => {
      // Create a tree in a directory that's not a git repo
      tree.write('test.txt', 'test content');
      flushChanges(tree.root, tree.listChanges());

      const result = isWithinGitRepo(tree);

      expect(result).toBe(false);
    });
  });
});
