/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ProjectConfiguration } from '@nx/devkit';
import * as devkit from '@nx/devkit';
import { describe, expect, it, vi } from 'vitest';
import {
  getRelativePathToRoot,
  getRelativePathToRootByDirectory,
  toProjectRelativePath,
} from './paths.js';
import { createTreeUsingTsSolutionSetup } from './test.js';

vi.mock('@nx/devkit', async () => {
  const actual = await vi.importActual('@nx/devkit');
  return {
    ...actual,
    readProjectConfiguration: vi.fn(),
  };
});
describe('paths utils', () => {
  describe('getRelativePathToRoot', () => {
    it('should return correct relative path for project in root', () => {
      const tree = createTreeUsingTsSolutionSetup();
      vi.spyOn(devkit, 'readProjectConfiguration').mockReturnValue({
        root: 'project',
        sourceRoot: 'project/src',
        type: 'application',
      });
      expect(getRelativePathToRoot(tree, 'test-project')).toBe('../');
    });
    it('should return correct relative path for nested project', () => {
      const tree = createTreeUsingTsSolutionSetup();
      vi.spyOn(devkit, 'readProjectConfiguration').mockReturnValue({
        root: 'apps/nested/project',
        sourceRoot: 'apps/nested/project/src',
        type: 'application',
      });
      expect(getRelativePathToRoot(tree, 'test-project')).toBe('../../../');
    });
  });
  describe('getRelativePathToRootByDirectory', () => {
    it('should return empty string for root directory', () => {
      expect(getRelativePathToRootByDirectory('')).toBe('');
    });
    it('should return "../" for single level directory', () => {
      expect(getRelativePathToRootByDirectory('project')).toBe('../');
    });
    it('should return correct path for nested directory', () => {
      expect(getRelativePathToRootByDirectory('apps/nested/project')).toBe(
        '../../../',
      );
    });
    it('should return empty string for the root project directory "."', () => {
      expect(getRelativePathToRootByDirectory('.')).toBe('');
    });
    it('should not count a leading "./" as a level', () => {
      expect(getRelativePathToRootByDirectory('./apps/project')).toBe('../../');
    });
    it('should count Windows-style separators', () => {
      expect(getRelativePathToRootByDirectory('apps\\project')).toBe('../../');
    });
    it('should handle directories with trailing slash', () => {
      expect(getRelativePathToRootByDirectory('apps/nested/project/')).toBe(
        '../../../',
      );
    });
    it('should handle directories with leading slash', () => {
      expect(getRelativePathToRootByDirectory('/apps/nested/project')).toBe(
        '../../../',
      );
    });
  });
  describe('toProjectRelativePath', () => {
    const project = (root: string) => ({ root }) as ProjectConfiguration;

    it('should return a path inside the project', () => {
      expect(
        toProjectRelativePath(project('apps/api'), 'apps/api/src/index.ts'),
      ).toBe('src/index.ts');
    });

    it('should step out of the project for a path elsewhere in the workspace', () => {
      expect(
        toProjectRelativePath(
          project('apps/api'),
          'packages/common/scripts/src/emulator',
        ),
      ).toBe('../../packages/common/scripts/src/emulator');
    });

    it('should normalise separators, so a Windows host writes a posix path', () => {
      // On Windows `path.relative` answers in backslashes, which would reach a
      // user's project.json. This stands in for that: the separator is whatever
      // the host's own `path.relative` produced.
      expect(
        toProjectRelativePath(project('apps/api'), 'apps/api/src\\index.ts'),
      ).toBe('src/index.ts');
    });
  });
});
