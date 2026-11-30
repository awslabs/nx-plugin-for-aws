/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The CPU architecture of the machine a generator is running on, named the way
 * `process.arch` names it.
 *
 * Generators read the host architecture through this function so that a test
 * can stand in another one by replacing it. Replacing `process.arch` itself
 * also changes which native binding package Nx loads.
 */
export const hostArch = (): string => process.arch;
