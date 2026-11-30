/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { hostArch } from './host-arch.js';
import { onHostArch, stubHostArch } from './test.js';

describe('test', () => {
  describe('stubHostArch', () => {
    const realArch = process.arch;
    const otherArch = realArch === 'arm64' ? 'x64' : 'arm64';

    it('should stand in the architecture the generators read', () => {
      const restore = stubHostArch(otherArch);
      try {
        expect(hostArch()).toBe(otherArch);
      } finally {
        restore();
      }
      expect(hostArch()).toBe(realArch);
    });

    it('should leave process.arch alone, which Nx reads to pick its native binding', () => {
      // Nx resolves @nx/nx-<platform>-<arch>-<libc> from process.arch the first
      // time it loads its native module, and caches the result. Under a stubbed
      // process.arch that package is absent, Nx falls back to its WebAssembly
      // build, and every generator that reads a project configuration dies with
      // "WorkspaceContext is not a constructor".
      const restore = stubHostArch(otherArch);
      try {
        expect(process.arch).toBe(realArch);
      } finally {
        restore();
      }
    });
  });

  describe('onHostArch', () => {
    it('should put the outer architecture back when nested', async () => {
      const restore = stubHostArch('arm64');
      try {
        await onHostArch('x64', () => {
          expect(hostArch()).toBe('x64');
        });
        expect(hostArch()).toBe('arm64');
      } finally {
        restore();
      }
      expect(hostArch()).toBe(process.arch);
    });
  });
});
