/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { installFinch, setFinchAsContainerEngine } from './finch-install';
import { smokeTest } from './smoke-test';

// Runs the full generator matrix with `containers.engine: finch` to verify
// every generator that ships container tooling honours the workspace
// override end-to-end. Linux only — installs the upstream Finch .deb and
// runs the finch-daemon (containerd-backed Docker-compatible socket).
smokeTest('pnpm', {
  variant: 'finch',
  setup: () => {
    installFinch();
    // `setup` returns an optional teardown function; Finch needs none.
    return undefined;
  },
  onProjectCreate: setFinchAsContainerEngine,
  // Finch's BuildKit races on the image export when two builds export a shared
  // layer at once; the other lanes build with the runner's Docker.
  serialContainerBuilds: true,
});
