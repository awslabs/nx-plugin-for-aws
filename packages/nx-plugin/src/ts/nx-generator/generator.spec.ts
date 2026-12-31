/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  addProjectConfiguration,
  type Tree,
  updateJson,
  writeJson,
} from '@nx/devkit';
import * as fs from 'fs';
import * as path from 'path';
import NxPluginForAwsPackageJson from '../../../package.json' with {
  type: 'json',
};
import NxPluginForAwsProjectJson from '../../../project.json' with {
  type: 'json',
};
import { declareDependencies } from '../../utils/declared-dependencies.js';
import { expectHasMetricTags } from '../../utils/metrics-assertions.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../utils/shared-constructs.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import {
  NX_GENERATOR_GENERATOR_INFO,
  tsNxGeneratorGenerator,
} from './generator.js';

const sharedConstructsDeclaration = declareDependencies()({
  ts: [...SHARED_CONSTRUCTS_DEPENDENCIES],
});

describe('nx-generator generator', () => {
  describe('within @aws/nx-plugin', () => {
    let tree: Tree;

    beforeEach(() => {
      tree = createTreeUsingTsSolutionSetup();

      const pathToRoot = path.resolve(import.meta.dirname, '../../../../..');

      // Copy relevant files from this repo into the tree
      [
        'package.json',
        'packages/nx-plugin/project.json',
        'packages/nx-plugin/package.json',
        'packages/nx-plugin/tsconfig.json',
        'docs/astro.config.mjs',
      ].forEach((file) => {
        tree.write(file, fs.readFileSync(path.join(pathToRoot, file)));
      });

      // The @aws/nx-plugin workspace is ESM; mark the root type explicitly so
      // the generator infers the module format the same way the preset sets it.
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        type: 'module',
      }));

      writeJson(tree, 'packages/nx-plugin/generators.json', {
        generators: {
          existing: {
            factory: './some/generator',
            schema: './some/schema.json',
            description: 'existing generator',
            metric: 'g40',
          },
          another: {
            factory: './some/other/generator',
            schema: './some/other/schema.json',
            description: 'other existing generator',
            metric: 'g41',
          },
        },
      });
    });

    it('should work when description is omitted', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'no#description',
      });

      // Check that the files exist
      const generatorDir = 'packages/nx-plugin/src/no-description';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();

      // Check generators.json was updated with empty description
      const generatorsJson = JSON.parse(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['no#description']).toBeDefined();
      expect(generatorsJson.generators['no#description'].description).toBe(
        'TODO: Add short description of the generator',
      );
    });

    it('should generate an example schema, generator and test', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      // Check that the files exist
      const generatorDir = 'packages/nx-plugin/src/foo-bar';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();

      // Snapshot the files
      expect(tree.read(`${generatorDir}/schema.json`, 'utf-8')).toMatchSnapshot(
        'schema.json',
      );
      expect(tree.read(`${generatorDir}/schema.d.ts`, 'utf-8')).toMatchSnapshot(
        'schema.d.ts',
      );
      expect(
        tree.read(`${generatorDir}/generator.ts`, 'utf-8'),
      ).toMatchSnapshot('generator.ts');
      expect(
        tree.read(`${generatorDir}/generator.spec.ts`, 'utf-8'),
      ).toMatchSnapshot('generator.spec.ts');
    });

    it('should add guide page to docs', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      // Check that the guide page exists
      const guidePath = 'docs/src/content/docs/en/guides/foo-bar.mdx';
      expect(tree.exists(guidePath)).toBeTruthy();

      // Snapshot the guide page
      expect(tree.read(guidePath, 'utf-8')).toMatchSnapshot('guide-page.mdx');

      // Check that the link was added to astro.config.mjs
      const astroConfig = tree.read('docs/astro.config.mjs', 'utf-8');
      expect(astroConfig).toContain("label: 'foo#bar'");
      expect(astroConfig).toContain("link: '/guides/foo-bar'");
    });

    it('should update generators.json', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      // Check generators.json was updated
      const generatorsJson = JSON.parse(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['foo#bar']).toBeDefined();
      expect(generatorsJson.generators['foo#bar'].factory).toBe(
        './src/foo-bar/generator',
      );
      expect(generatorsJson.generators['foo#bar'].schema).toBe(
        './src/foo-bar/schema.json',
      );
      expect(generatorsJson.generators['foo#bar'].metric).toBe('g42');

      // Snapshot generators.json
      expect(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      ).toMatchSnapshot('generators.json');

      // Check package.json has generators entry
      const packageJson = JSON.parse(
        tree.read('packages/nx-plugin/package.json', 'utf-8'),
      );
      expect(packageJson.generators).toBe('./generators.json');
    });

    it('should update generators.json with out of order metric', async () => {
      writeJson(tree, 'packages/nx-plugin/generators.json', {
        generators: {
          existing: {
            factory: './some/generator',
            schema: './some/schema.json',
            description: 'existing generator',
            metric: 'g51',
          },
          another: {
            factory: './some/other/generator',
            schema: './some/other/schema.json',
            description: 'other existing generator',
            metric: 'g3',
          },
        },
      });

      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      // Check generators.json was updated
      const generatorsJson = JSON.parse(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['foo#bar'].metric).toBe('g52');
    });

    it('should handle an empty list of existing generators', async () => {
      // Reset generators.json to have an empty generators object
      writeJson(tree, 'packages/nx-plugin/generators.json', {
        generators: {},
      });

      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'empty#test',
        description: 'Some description',
      });

      // Check that the metric is g1
      const generatorsJson = JSON.parse(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['empty#test'].metric).toBe('g1');
    });

    it('should preserve the metric on same-name re-run', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      const generatorsJsonAfterFirstRun = JSON.parse(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      );
      const metricAfterFirstRun =
        generatorsJsonAfterFirstRun.generators['foo#bar'].metric;
      expect(metricAfterFirstRun).toBe('g42');

      // Re-run with the same name
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      const generatorsJsonAfterSecondRun = JSON.parse(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      );

      // The metric should be unchanged on re-run
      expect(generatorsJsonAfterSecondRun.generators['foo#bar'].metric).toBe(
        metricAfterFirstRun,
      );

      // Other entries should not be corrupted
      expect(generatorsJsonAfterSecondRun.generators['existing']).toEqual(
        generatorsJsonAfterFirstRun.generators['existing'],
      );
      expect(generatorsJsonAfterSecondRun.generators['another']).toEqual(
        generatorsJsonAfterFirstRun.generators['another'],
      );
    });

    it('should preserve user-implemented files on same-name re-run', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      // Simulate the user implementing the scaffolded generator
      const generatorPath = 'packages/nx-plugin/src/foo-bar/generator.ts';
      const userContent = '// my implemented generator\n';
      tree.write(generatorPath, userContent);

      // Re-run with the same name
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      // The user's implementation must be preserved, not overwritten by the scaffold
      expect(tree.read(generatorPath, 'utf-8')).toBe(userContent);
    });

    it('should support a nested directory', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'nested#test',
        directory: 'nested/dir',
        description: 'Some description',
      });

      // Check that the files exist in the nested directory
      const generatorDir = 'packages/nx-plugin/src/nested/dir';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();

      // Check generators.json was updated with correct paths
      const generatorsJson = JSON.parse(
        tree.read('packages/nx-plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['nested#test']).toBeDefined();
      expect(generatorsJson.generators['nested#test'].factory).toBe(
        './src/nested/dir/generator',
      );
      expect(generatorsJson.generators['nested#test'].schema).toBe(
        './src/nested/dir/schema.json',
      );
    });

    it('should import utils relative to a directory with a leading ./', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'nested#test',
        directory: './nested',
        description: 'Some description',
      });

      const generator = tree.read(
        'packages/nx-plugin/src/nested/generator.ts',
        'utf-8',
      );
      expect(generator).toContain(`from '../utils/nx';`);
      const spec = tree.read(
        'packages/nx-plugin/src/nested/generator.spec.ts',
        'utf-8',
      );
      expect(spec).toContain(`from '../utils/test';`);
    });

    it('should import utils relative to the source root when the directory is .', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'root#test',
        directory: '.',
        description: 'Some description',
      });

      const generator = tree.read(
        'packages/nx-plugin/src/generator.ts',
        'utf-8',
      );
      expect(generator).toContain(`from './utils/nx';`);
    });

    it('should add a ts# generator to the ts sdk', async () => {
      tree.write(
        'packages/nx-plugin/src/sdk/ts.ts',
        `export { tsProjectGenerator } from '../ts/lib/generator';\n`,
      );

      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'ts#cool-thing',
        description: 'Some description',
      });

      const sdk = tree.read('packages/nx-plugin/src/sdk/ts.ts', 'utf-8');
      expect(sdk).toContain(
        `export { tsCoolThingGenerator } from '../ts-cool-thing/generator';`,
      );
      expect(sdk).toContain(
        `export type { TsCoolThingGeneratorSchema } from '../ts-cool-thing/schema';`,
      );
      // Existing exports preserved
      expect(sdk).toContain(
        `export { tsProjectGenerator } from '../ts/lib/generator';`,
      );
    });

    it('should add a py# generator to the py sdk', async () => {
      tree.write('packages/nx-plugin/src/sdk/py.ts', '');

      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'py#cool-thing',
        description: 'Some description',
      });

      const sdk = tree.read('packages/nx-plugin/src/sdk/py.ts', 'utf-8');
      expect(sdk).toContain(
        `export { pyCoolThingGenerator } from '../py-cool-thing/generator';`,
      );
      expect(sdk).toContain(
        `export type { PyCoolThingGeneratorSchema } from '../py-cool-thing/schema';`,
      );
    });

    it('should add a ts# generator to the ts sdk in a nested directory', async () => {
      tree.write('packages/nx-plugin/src/sdk/ts.ts', '');

      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'ts#cool-thing',
        directory: 'nested/dir',
        description: 'Some description',
      });

      const sdk = tree.read('packages/nx-plugin/src/sdk/ts.ts', 'utf-8');
      expect(sdk).toContain(
        `export { tsCoolThingGenerator } from '../nested/dir/generator';`,
      );
      expect(sdk).toContain(
        `export type { TsCoolThingGeneratorSchema } from '../nested/dir/schema';`,
      );
    });

    it('should not duplicate the sdk export on a same-name re-run', async () => {
      tree.write('packages/nx-plugin/src/sdk/ts.ts', '');

      const options = {
        project: NxPluginForAwsProjectJson.name,
        name: 'ts#cool-thing',
        description: 'Some description',
      };
      await tsNxGeneratorGenerator(tree, options);
      await tsNxGeneratorGenerator(tree, options);

      const sdk = tree.read('packages/nx-plugin/src/sdk/ts.ts', 'utf-8');
      const occurrences =
        sdk.split(`from '../ts-cool-thing/generator';`).length - 1;
      expect(occurrences).toBe(1);
    });

    it('should not add an sdk export for generators without a known prefix', async () => {
      tree.write('packages/nx-plugin/src/sdk/ts.ts', '');
      tree.write('packages/nx-plugin/src/sdk/py.ts', '');

      await tsNxGeneratorGenerator(tree, {
        project: NxPluginForAwsProjectJson.name,
        name: 'foo#bar',
        description: 'Some description',
      });

      expect(tree.read('packages/nx-plugin/src/sdk/ts.ts', 'utf-8')).toBe('');
      expect(tree.read('packages/nx-plugin/src/sdk/py.ts', 'utf-8')).toBe('');
    });

    it('should throw if given a project that is not @aws/nx-plugin', async () => {
      // Add a different project configuration
      addProjectConfiguration(tree, 'other-project', {
        root: 'packages/other-project',
        sourceRoot: 'packages/other-project/src',
      });
      tree.write('packages/other-project/tsconfig.json', '{}');

      // Expect the generator to throw an error
      await expect(
        tsNxGeneratorGenerator(tree, {
          project: 'other-project',
          name: 'should#fail',
          description: 'Some description',
        }),
      ).rejects.toThrow(
        `Generators should be added to the ${NxPluginForAwsPackageJson.name} project.`,
      );
    });
  });

  describe('within another workspace', () => {
    let tree: Tree;

    beforeEach(() => {
      tree = createTreeUsingTsSolutionSetup();

      writeJson(tree, 'package.json', {
        name: '@myorg/monorepo',
        type: 'module',
      });

      writeJson(tree, 'tools/plugin/tsconfig.json', {});

      addProjectConfiguration(tree, '@test/plugin', {
        root: 'tools/plugin',
        sourceRoot: 'tools/plugin/src',
      });
    });

    it('should throw an error when the project has no tsconfig', async () => {
      // Create a new project without a tsconfig
      addProjectConfiguration(tree, '@test/no-tsconfig', {
        root: 'tools/no-tsconfig',
        sourceRoot: 'tools/no-tsconfig/src',
      });

      // Expect the generator to throw an error
      await expect(
        tsNxGeneratorGenerator(tree, {
          project: '@test/no-tsconfig',
          name: 'should#fail',
          description: 'Some description',
        }),
      ).rejects.toThrow(
        'Selected plugin project @test/no-tsconfig is not a TypeScript project',
      );
    });

    it('should throw when there is no root package.json', async () => {
      // Remove the root package.json
      tree.delete('package.json');

      await expect(
        tsNxGeneratorGenerator(tree, {
          project: '@test/plugin',
          name: 'no#root#pkg',
          description: 'Generator with no root package.json',
        }),
      ).rejects.toThrow();
    });

    it('should work when generators.json is empty', async () => {
      // Create an empty generators.json
      writeJson(tree, 'tools/plugin/generators.json', {});

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'empty#generators',
        description: 'Generator with empty generators.json',
      });

      // Check that the files exist
      const generatorDir = 'tools/plugin/src/empty-generators';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();

      // Check generators.json was updated correctly
      const generatorsJson = JSON.parse(
        tree.read('tools/plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators).toBeDefined();
      expect(generatorsJson.generators['empty#generators']).toBeDefined();
      expect(generatorsJson.generators['empty#generators'].factory).toBe(
        './src/empty-generators/generator',
      );
      expect(generatorsJson.generators['empty#generators'].schema).toBe(
        './src/empty-generators/schema.json',
      );
      expect(generatorsJson.generators['empty#generators'].description).toBe(
        'Generator with empty generators.json',
      );
    });

    it('should work when description is omitted', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'no#description',
      });

      // Check that the files exist
      const generatorDir = 'tools/plugin/src/no-description';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();

      // Check generators.json was updated with empty description
      const generatorsJson = JSON.parse(
        tree.read('tools/plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['no#description']).toBeDefined();
      expect(generatorsJson.generators['no#description'].description).toBe(
        'TODO: Add short description of the generator',
      );
    });

    it('should generate an example schema, generator and test', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'foo#bar',
        description: 'Some description',
      });

      // Check that the files exist
      const generatorDir = 'tools/plugin/src/foo-bar';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();

      // Snapshot the files
      expect(tree.read(`${generatorDir}/schema.json`, 'utf-8')).toMatchSnapshot(
        'local-schema.json',
      );
      expect(tree.read(`${generatorDir}/schema.d.ts`, 'utf-8')).toMatchSnapshot(
        'local-schema.d.ts',
      );
      expect(
        tree.read(`${generatorDir}/generator.ts`, 'utf-8'),
      ).toMatchSnapshot('local-generator.ts');
      expect(
        tree.read(`${generatorDir}/generator.spec.ts`, 'utf-8'),
      ).toMatchSnapshot('local-generator.spec.ts');
    });

    it('should import the generator with a .js extension in an ESM workspace', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'foo#bar',
        description: 'Some description',
      });

      // `nodenext` resolution requires the explicit extension, so an
      // extensionless relative import fails `typecheck` with TS2835.
      expect(
        tree.read('tools/plugin/src/foo-bar/generator.spec.ts', 'utf-8'),
      ).toContain(`from './generator.js'`);
    });

    it('should import the generator without an extension in a CommonJS workspace', async () => {
      writeJson(tree, 'package.json', {
        name: '@myorg/monorepo',
        type: 'commonjs',
      });

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'foo#bar',
        description: 'Some description',
      });

      expect(
        tree.read('tools/plugin/src/foo-bar/generator.spec.ts', 'utf-8'),
      ).toContain(`from './generator'`);
    });

    it('should support a nested directory', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'nested#test',
        directory: 'nested/dir',
        description: 'Some description',
      });

      // Check that the files exist in the nested directory
      const generatorDir = 'tools/plugin/src/nested/dir';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();

      // Check generators.json was updated with correct paths
      const generatorsJson = JSON.parse(
        tree.read('tools/plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['nested#test']).toBeDefined();
      expect(generatorsJson.generators['nested#test'].factory).toBe(
        './src/nested/dir/generator',
      );
      expect(generatorsJson.generators['nested#test'].schema).toBe(
        './src/nested/dir/schema.json',
      );
    });

    it('should update generators.json', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'foo#bar',
        description: 'Some description',
      });

      // Check generators.json was updated
      const generatorsJson = JSON.parse(
        tree.read('tools/plugin/generators.json', 'utf-8'),
      );
      expect(generatorsJson.generators['foo#bar']).toBeDefined();
      expect(generatorsJson.generators['foo#bar'].factory).toBe(
        './src/foo-bar/generator',
      );
      expect(generatorsJson.generators['foo#bar'].schema).toBe(
        './src/foo-bar/schema.json',
      );
      expect(generatorsJson.generators['foo#bar'].metric).toBeUndefined(); // No metric in non-AWS plugin

      // Snapshot generators.json
      expect(
        tree.read('tools/plugin/generators.json', 'utf-8'),
      ).toMatchSnapshot('local-generators.json');
    });

    it('should create package.json if it does not exist', async () => {
      // Ensure package.json doesn't exist
      expect(tree.exists('tools/plugin/package.json')).toBeFalsy();

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'create#pkg',
      });

      // Check package.json was created with the correct content
      expect(tree.exists('tools/plugin/package.json')).toBeTruthy();
      const packageJson = JSON.parse(
        tree.read('tools/plugin/package.json', 'utf-8'),
      );
      expect(packageJson.name).toBe('@test/plugin');
      expect(packageJson.generators).toBe('./generators.json');
    });

    it('should update package.json if it exists but does not have generators entry', async () => {
      // Create package.json without generators entry
      writeJson(tree, 'tools/plugin/package.json', {
        name: '@test/plugin',
        version: '1.0.0',
      });

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'update#pkg',
      });

      // Check package.json was updated with generators entry
      const packageJson = JSON.parse(
        tree.read('tools/plugin/package.json', 'utf-8'),
      );
      expect(packageJson.name).toBe('@test/plugin');
      expect(packageJson.version).toBe('1.0.0');
      expect(packageJson.generators).toBe('./generators.json');
    });

    it('should not modify existing generators entry in package.json', async () => {
      // Create package.json with custom generators entry
      writeJson(tree, 'tools/plugin/package.json', {
        name: '@test/plugin',
        version: '1.0.0',
        generators: './custom-generators.json',
      });

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'preserve#generators',
      });

      // Check package.json still has the original generators entry
      const packageJson = JSON.parse(
        tree.read('tools/plugin/package.json', 'utf-8'),
      );
      expect(packageJson.generators).toBe('./custom-generators.json');
    });

    it('should generate an example template file', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'template#test',
        description: 'Some description',
      });

      // Check that the template file exists
      const templatePath =
        'tools/plugin/src/template-test/files/hello.ts.template';
      expect(tree.exists(templatePath)).toBeTruthy();

      // Snapshot the template file
      expect(tree.read(templatePath, 'utf-8')).toMatchSnapshot(
        'hello.ts.template',
      );
    });

    it('should not force module to commonjs in tsconfig.json', async () => {
      // Set up a tsconfig.json without module set
      writeJson(tree, 'tools/plugin/tsconfig.json', {});

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'module#test',
        description: 'Test module setting',
      });

      // Nx 23 loads `.ts` generators as ESM via native type stripping, so the
      // plugin must not be forced to commonjs.
      const tsConfig = JSON.parse(
        tree.read('tools/plugin/tsconfig.json', 'utf-8'),
      );
      expect(tsConfig.compilerOptions?.module).not.toBe('commonjs');
    });

    it('should work when there is no sourceRoot', async () => {
      // Create a project configuration without sourceRoot
      addProjectConfiguration(tree, '@test/no-source-root', {
        root: 'tools/no-source-root',
      });

      // Create tsconfig.json for the project
      writeJson(tree, 'tools/no-source-root/tsconfig.json', {});

      await tsNxGeneratorGenerator(tree, {
        project: '@test/no-source-root',
        name: 'no#source#root',
        description: 'Generator in project without sourceRoot',
      });

      // Check that the files exist in the default src directory
      const generatorDir = 'tools/no-source-root/src/no-source-root';
      expect(tree.exists(`${generatorDir}/schema.json`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/schema.d.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.ts`)).toBeTruthy();
      expect(tree.exists(`${generatorDir}/generator.spec.ts`)).toBeTruthy();
    });

    it('should add an export declaration to index.ts', async () => {
      // Create an index.ts file in the source root
      tree.write('tools/plugin/src/index.ts', '// This is the index file');

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'export#test',
        description: 'Generator with export test',
      });

      // Check that the export was added to index.ts (NodeNext `.js` specifier)
      const indexContent = tree.read('tools/plugin/src/index.ts', 'utf-8');
      expect(indexContent).toContain(
        "export * from './export-test/generator.js';",
      );
    });

    it('should add the export to index.ts below the license header', async () => {
      // license#sync writes the header as the file's leading comment; an export
      // inserted above it leaves the header mid-file, so the next sync adds a
      // second one.
      const header = `/**\n * Copyright Test Inc.\n */`;
      tree.write('tools/plugin/src/index.ts', `${header}\n`);

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'export#test',
        description: 'Generator with export test',
      });

      const indexContent = tree.read('tools/plugin/src/index.ts', 'utf-8');
      expect(indexContent.startsWith(header)).toBe(true);
      expect(indexContent).toContain(
        "export * from './export-test/generator.js';",
      );
    });

    it('should preserve user-implemented files on same-name re-run', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'my#generator',
        description: 'Some description',
      });

      // Simulate the user implementing the scaffolded generator
      const generatorPath = 'tools/plugin/src/my-generator/generator.ts';
      const userContent = '// my implemented generator\n';
      tree.write(generatorPath, userContent);

      // Re-run with the same name
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'my#generator',
        description: 'Some description',
      });

      // The user's implementation must be preserved, not overwritten by the scaffold
      expect(tree.read(generatorPath, 'utf-8')).toBe(userContent);
    });

    it('should add generator metric to app.ts', async () => {
      await sharedConstructsGenerator(
        tree,
        { iac: 'cdk' },
        sharedConstructsDeclaration,
      );

      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'foo#bar-baz',
      });

      expectHasMetricTags(tree, NX_GENERATOR_GENERATOR_INFO.metric);
    });

    it('should add component generator metadata', async () => {
      await tsNxGeneratorGenerator(tree, {
        project: '@test/plugin',
        name: 'test-generator',
      });

      const projectConfig = JSON.parse(
        tree.read('tools/plugin/project.json', 'utf-8'),
      );

      expect(projectConfig.metadata).toBeDefined();
      expect(projectConfig.metadata.components).toBeDefined();
      expect(projectConfig.metadata.components).toHaveLength(1);
      expect(projectConfig.metadata.components[0]).toEqual({
        generator: NX_GENERATOR_GENERATOR_INFO.id,
        path: 'src/test-generator',
        name: 'test-generator',
      });
    });
  });
});
