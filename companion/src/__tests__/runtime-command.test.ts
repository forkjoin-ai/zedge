import { describe, expect, test } from '@a0n/gnosis/test';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  buildTypeScriptEntrypointCommand,
  resolveTypeScriptEntrypointCommand,
} from '../runtime-command';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultLauncher = resolve(__dirname, '../../../scripts/run-ts-entry.sh');

describe('runtime command resolution', () => {
  test('builds wrapper-backed entrypoint commands', () => {
    const command = buildTypeScriptEntrypointCommand(
      'src/index.ts',
      '/tmp/run-ts-entry.sh'
    );

    expect(command.command).toBe('/tmp/run-ts-entry.sh');
    expect(command.args).toEqual(['src/index.ts']);
    expect(command.display).toBe('/tmp/run-ts-entry.sh src/index.ts');
  });

  test('resolves the repo launcher for companion entrypoints', () => {
    const command = resolveTypeScriptEntrypointCommand('src/index.ts');

    if (process.platform === 'win32') {
      const tsxCli = resolve(
        __dirname,
        '../../../../../node_modules/tsx/dist/cli.mjs'
      );
      const tsconfig = resolve(__dirname, '../../tsconfig.json');
      expect(command.command).toBe(process.execPath);
      expect(command.args).toEqual([
        tsxCli,
        '--tsconfig',
        tsconfig,
        'src/index.ts',
      ]);
    } else {
      expect(command.command).toBe(defaultLauncher);
      expect(command.args).toEqual(['src/index.ts']);
    }
  });
});
