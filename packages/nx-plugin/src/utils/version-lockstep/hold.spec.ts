/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { IPyDepVersion, ITerraformProviderVersion } from '../versions.js';
import { PY_VERSIONS, TERRAFORM_VERSIONS } from '../versions.js';
import {
  holdPinnedVersions,
  PY_VERSION_HOLDS,
  TERRAFORM_VERSION_HOLDS,
  type VersionHold,
} from './hold.js';

describe('holdPinnedVersions', () => {
  const holds: VersionHold<IPyDepVersion>[] = [
    { name: 'httpx', reason: 'httpx breaks things', liftWhen: 'it is fixed' },
  ];

  it('keeps a held pin at its current version and reports why', () => {
    const proposed = { httpx: '==2.0.0', boto3: '==3.0.0' };

    const notes = holdPinnedVersions(holds, { httpx: '==1.0.0' }, proposed);

    // Only the held pin is put back; the rest of the run's proposals stand.
    expect(proposed).toEqual({ httpx: '==1.0.0', boto3: '==3.0.0' });
    expect(notes).toEqual([
      {
        name: 'httpx',
        note: 'httpx held at ==1.0.0 (==2.0.0 available): httpx breaks things. Lift when it is fixed',
      },
    ]);
  });

  it('reports nothing when the run proposed no change to a held pin', () => {
    const proposed = { httpx: '==1.0.0' };
    expect(holdPinnedVersions(holds, { httpx: '==1.0.0' }, proposed)).toEqual(
      [],
    );
    expect(proposed).toEqual({ httpx: '==1.0.0' });
  });

  it('ignores a held pin the run proposed nothing for', () => {
    const proposed = { boto3: '==3.0.0' };
    expect(holdPinnedVersions(holds, { httpx: '==1.0.0' }, proposed)).toEqual(
      [],
    );
    expect(proposed).toEqual({ boto3: '==3.0.0' });
  });

  it('holds a Terraform provider at its current version and still moves the others', () => {
    const terraformHolds: VersionHold<ITerraformProviderVersion>[] = [
      { name: 'aws', reason: 'aws breaks things', liftWhen: 'it is fixed' },
    ];
    const proposed = { aws: '6.70.0', random: '3.10.0' };

    const notes = holdPinnedVersions(
      terraformHolds,
      { aws: '6.69.1', random: '3.9.1' },
      proposed,
    );

    expect(proposed).toEqual({ aws: '6.69.1', random: '3.10.0' });
    expect(notes).toEqual([
      {
        name: 'aws',
        note: 'aws held at 6.69.1 (6.70.0 available): aws breaks things. Lift when it is fixed',
      },
    ]);
  });
});

describe('PY_VERSION_HOLDS', () => {
  it.each([
    'opentelemetry-api',
    'opentelemetry-exporter-otlp-proto-http',
    'opentelemetry-propagator-aws-xray',
    'opentelemetry-sdk',
    'opentelemetry-sdk-extension-aws',
  ] as const)(
    'keeps %s compatible when the update proposes a newer version',
    (name) => {
      const proposed = { ...PY_VERSIONS, [name]: '==999.0.0' };
      const notes = holdPinnedVersions(PY_VERSION_HOLDS, PY_VERSIONS, proposed);

      expect(proposed).toEqual(PY_VERSIONS);
      expect(notes.map((note) => note.name)).toEqual([name]);
    },
  );

  it('allows ADOT and Langfuse updates while retaining ADOT dependency pins', () => {
    const upgrades = {
      'aws-opentelemetry-distro': '==999.0.0',
      langfuse: '==999.0.0',
    };
    const proposed = {
      ...PY_VERSIONS,
      ...upgrades,
      'opentelemetry-api': '==999.0.0',
    };

    const notes = holdPinnedVersions(PY_VERSION_HOLDS, PY_VERSIONS, proposed);

    expect(proposed).toEqual({ ...PY_VERSIONS, ...upgrades });
    expect(notes.map(({ name }) => name)).toEqual(['opentelemetry-api']);
  });

  it('holds ty at the pinned version when a newer one is available', () => {
    const proposed: Record<string, string> = {
      ...PY_VERSIONS,
      ty: '==0.0.999',
    };

    const notes = holdPinnedVersions(PY_VERSION_HOLDS, PY_VERSIONS, proposed);

    expect(proposed).toEqual(PY_VERSIONS);
    expect(notes).toHaveLength(1);
    expect(notes[0].name).toBe('ty');
    expect(notes[0].note).toContain(`ty held at ${PY_VERSIONS.ty}`);
    expect(notes[0].note).toContain('==0.0.999 available');
    expect(notes[0].note).toContain('Lift when');
  });

  it('holds both strands-agents pins at the pinned version when a newer one is available', () => {
    const proposed: Record<string, string> = {
      ...PY_VERSIONS,
      'strands-agents': '==999.0.0',
      'strands-agents[a2a]': '==999.0.0',
    };

    const notes = holdPinnedVersions(PY_VERSION_HOLDS, PY_VERSIONS, proposed);

    // Both keys are held: holdPinnedVersions matches on the pin name, and the
    // a2a extra is a separate key the a2a protocol vends on its own.
    expect(proposed).toEqual(PY_VERSIONS);
    expect(notes.map(({ name }) => name)).toEqual([
      'strands-agents',
      'strands-agents[a2a]',
    ]);
    for (const note of notes) {
      expect(note.note).toContain(
        `held at ${PY_VERSIONS['strands-agents']} (==999.0.0 available)`,
      );
      expect(note.note).toContain('Lift when');
    }
  });

  it('gives every hold a pinned package, a reason and a lift condition', () => {
    for (const { name, reason, liftWhen } of PY_VERSION_HOLDS) {
      expect(PY_VERSIONS[name]).toMatch(/^==/);
      expect(reason).not.toBe('');
      expect(liftWhen).not.toBe('');
    }
  });

  // A hold's reason names the version ADOT requires, and the pin is only
  // correct while it equals that version. The reason is prose, so moving the
  // pin without rewriting it leaves the hold set claiming a version the table
  // no longer holds — which is how the ADOT 0.22.0 -> 0.24.0 bump shipped pins
  // that could not resolve.
  it('names, in each ADOT hold, the version its pin is actually held at', () => {
    const adotHolds = PY_VERSION_HOLDS.filter(({ reason }) =>
      reason.startsWith('the generated ADOT distribution requires'),
    );
    expect(adotHolds.length).toBeGreaterThan(0);

    for (const { name, reason } of adotHolds) {
      const match = /requires (\S+) (\d\S*)$/.exec(reason);
      expect(
        match,
        `${name}'s reason does not name a package and version`,
      ).not.toBeNull();
      const [, named, version] = match as RegExpExecArray;
      expect(named, `${name}'s reason names ${named}`).toBe(name);
      expect(`==${version}`, `${name}'s reason disagrees with its pin`).toBe(
        PY_VERSIONS[name],
      );
    }
  });
});

describe('TERRAFORM_VERSION_HOLDS', () => {
  it('lets aws move when the registry offers a newer release, and still moves the other providers', () => {
    const proposed: Record<string, string> = {
      ...TERRAFORM_VERSIONS,
      aws: '6.70.0',
      random: '3.10.0',
    };

    const notes = holdPinnedVersions(
      TERRAFORM_VERSION_HOLDS,
      TERRAFORM_VERSIONS,
      proposed,
    );

    expect(proposed).toEqual({
      ...TERRAFORM_VERSIONS,
      aws: '6.70.0',
      random: '3.10.0',
    });
    expect(notes).toEqual([]);
  });

  it('gives every hold a pinned provider, a reason and a lift condition', () => {
    for (const { name, reason, liftWhen } of TERRAFORM_VERSION_HOLDS) {
      expect(TERRAFORM_VERSIONS[name]).toMatch(/^\d+\.\d+\.\d+$/);
      expect(reason).not.toBe('');
      expect(liftWhen).not.toBe('');
    }
  });
});
