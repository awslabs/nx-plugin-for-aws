/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/** What happened to one file this migration was pointed at. */
export type Outcome =
  | { readonly state: 'rewritten' }
  /** Already lazy, or not present, so there was nothing to do. */
  | { readonly state: 'unchanged' }
  /** Diverged from the generated shape: left alone, with work for the user. */
  | { readonly state: 'skipped'; readonly note: string };

export const REWRITTEN: Outcome = { state: 'rewritten' };
export const UNCHANGED: Outcome = { state: 'unchanged' };
export const skipped = (note: string): Outcome => ({ state: 'skipped', note });
