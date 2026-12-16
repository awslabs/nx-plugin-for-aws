/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TsProjectGeneratorSchema } from '../../ts/lib/schema';
import type { IacOption } from '../../utils/iac.js';

export interface TsOrpcApiGeneratorSchema {
  name: string;
  infra: 'rest-lambda' | 'http-lambda' | 'none';
  integrationPattern?: 'isolated' | 'shared';
  auth: 'iam' | 'cognito' | 'custom';
  directory?: TsProjectGeneratorSchema['directory'];
  subDirectory?: TsProjectGeneratorSchema['subDirectory'];
  iac: IacOption;
  preferInstallDependencies?: boolean;
}
