import { existsSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

export interface TypeScriptEntrypointCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly display: string;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const TS_ENTRY_LAUNCHER = resolve(__dirname, '../../scripts/run-ts-entry.sh');

/**
 * Builds the Type Script Entrypoint Command.
 */
export function buildTypeScriptEntrypointCommand(
  entryPath: string,
  launcherPath = TS_ENTRY_LAUNCHER
): TypeScriptEntrypointCommand {
  return {
    command: launcherPath,
    args: [entryPath],
    display: `${launcherPath} ${entryPath}`,
  };
}

/**
 * Resolves the Type Script Entrypoint Command.
 */
export function resolveTypeScriptEntrypointCommand(
  entryPath: string
): TypeScriptEntrypointCommand {
  if (entryPath.endsWith('.mjs') || entryPath.endsWith('.js')) {
    return {
      command: process.execPath,
      args: [entryPath],
      display: `${process.execPath} ${entryPath}`,
    };
  }
  return buildTypeScriptEntrypointCommand(entryPath);
}

/** Prefer bundled dist/companion.mjs when present (stable launchd path). */
export function resolveCompanionEntryPath(
  repoRoot: string | undefined,
  cwd: string
): string {
  // Source launch uses the repository compiler host and preserves module paths.
  // The dist companion remains opt-in until its external closure is qualified.
  const preferDist =
    process.env.ZEDGE_COMPANION_USE_DIST === '1' ||
    process.env.ZEDGE_COMPANION_DIST === '1';
  const roots = [
    repoRoot,
    cwd,
    resolve(__dirname, '..'),
  ].filter((value): value is string => Boolean(value));

  if (preferDist) {
    for (const root of roots) {
      const distLauncher = resolve(
        root,
        'open-source/zedge/companion/dist/companion-entry.mjs'
      );
      if (existsSync(distLauncher)) {
        return distLauncher;
      }
      const distEntry = resolve(
        root,
        'open-source/zedge/companion/dist/companion.mjs'
      );
      if (existsSync(distEntry)) {
        return distEntry;
      }
      const localDist = resolve(root, 'dist/companion.mjs');
      if (existsSync(localDist)) {
        return localDist;
      }
    }
  }

  if (repoRoot) {
    return resolve(repoRoot, 'open-source/zedge/companion/src/index.ts');
  }
  const cwdEntry = resolve(cwd, 'src/index.ts');
  const monorepoEntry = resolve(
    cwd,
    'open-source/zedge/companion/src/index.ts'
  );
  if (cwd.endsWith('open-source/zedge/companion')) {
    return cwdEntry;
  }
  return monorepoEntry;
}