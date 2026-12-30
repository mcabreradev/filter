import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveRelativeSpecifier,
  rewriteBuildEsmSpecifiers,
} from '../scripts/resolve-esm-specifiers';

const tempDirs: string[] = [];

function createFixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'filter-esm-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeFixtureFile(root: string, relativePath: string, content: string): string {
  const fullPath = join(root, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
  return fullPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('resolve-esm-specifiers', () => {
  it('rewrites extensionless files, directory imports, re-exports, and dynamic imports', () => {
    const dir = createFixtureDir();
    writeFixtureFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFixtureFile(dir, 'util.js', 'export const answer = 42;\n');
    writeFixtureFile(dir, 'sub/index.js', "export { greet } from './greet';\n");
    writeFixtureFile(dir, 'sub/greet.js', 'export const greet = () => "hi";\n');
    writeFixtureFile(dir, 'sub/sibling.js', 'export const fromDot = 1;\n');
    writeFixtureFile(
      dir,
      'sub/reexport.js',
      [
        "export * from '..';",
        'export * as selfDir from ".";',
        "export { answer } from '../util.js';",
      ].join('\n'),
    );
    writeFixtureFile(
      dir,
      'index.js',
      [
        "import { answer } from './util';",
        'import { greet } from "./sub";',
        "import 'react';",
        "export * from './sub';",
        "export { answer } from './util';",
        "export * as ns from './sub';",
        "export const note = \"from './util'\";",
        "// import './nonexistent'",
        "export const loadUtil = () => import('./util');",
        "export const loadSub = () => import('./sub');",
        'export { answer, greet };',
      ].join('\n'),
    );

    const summary = rewriteBuildEsmSpecifiers(dir);
    expect(summary.filesScanned).toBe(6);
    expect(summary.filesModified).toBe(3);
    expect(summary.specifiersRewritten).toBe(10);

    const indexOut = readFileSync(join(dir, 'index.js'), 'utf8');
    expect(indexOut).toContain("import { answer } from './util.js';");
    expect(indexOut).toContain('import { greet } from "./sub/index.js";');
    expect(indexOut).toContain("import 'react';");
    expect(indexOut).toContain("export * from './sub/index.js';");
    expect(indexOut).toContain("export { answer } from './util.js';");
    expect(indexOut).toContain("export * as ns from './sub/index.js';");
    expect(indexOut).toContain("export const note = \"from './util'\";");
    expect(indexOut).toContain("// import './nonexistent'");
    expect(indexOut).toContain("export const loadUtil = () => import('./util.js');");
    expect(indexOut).toContain("export const loadSub = () => import('./sub/index.js');");

    const subIndexOut = readFileSync(join(dir, 'sub/index.js'), 'utf8');
    expect(subIndexOut).toBe("export { greet } from './greet.js';\n");

    const reexportOut = readFileSync(join(dir, 'sub/reexport.js'), 'utf8');
    expect(reexportOut).toContain("export * from '../index.js';");
    expect(reexportOut).toContain('export * as selfDir from "./index.js";');
    expect(reexportOut).toContain("export { answer } from '../util.js';");
  });

  it('rewrites declaration imports including type-only modules and import() type nodes', () => {
    const dir = createFixtureDir();
    writeFixtureFile(dir, 'types/index.d.ts', 'export interface Item { id: number }\n');
    writeFixtureFile(dir, 'types/extra.types.d.ts', 'export type Extra = string;\n');
    writeFixtureFile(
      dir,
      'index.d.ts',
      [
        "import type { Item } from './types';",
        "import type { Extra } from './types/extra.types';",
        "export type InlineItem = import('./types').Item;",
        "export type InlineExtra = import('./types/extra.types').Extra;",
        "export * from './types';",
        'export type Combined = Item & { extra: Extra };',
      ].join('\n'),
    );

    const summary = rewriteBuildEsmSpecifiers(dir);
    expect(summary.filesModified).toBe(1);
    expect(summary.specifiersRewritten).toBe(5);

    const dtsOut = readFileSync(join(dir, 'index.d.ts'), 'utf8');
    expect(dtsOut).toContain("import type { Item } from './types/index.js';");
    expect(dtsOut).toContain("import type { Extra } from './types/extra.types.js';");
    expect(dtsOut).toContain("export type InlineItem = import('./types/index.js').Item;");
    expect(dtsOut).toContain(
      "export type InlineExtra = import('./types/extra.types.js').Extra;",
    );
    expect(dtsOut).toContain("export * from './types/index.js';");
  });

  it('preserves bare and already-explicit specifiers and keeps trailing-slash dirs valid', () => {
    const dir = createFixtureDir();
    writeFixtureFile(dir, 'dir/index.js', 'export const ok = true;\n');
    const entry = writeFixtureFile(dir, 'entry.js', '');

    expect(resolveRelativeSpecifier('@angular/core', entry, false)).toBe('@angular/core');
    expect(resolveRelativeSpecifier('./dir/', entry, false)).toBe('./dir/index.js');
    expect(resolveRelativeSpecifier('./dir/index.js', entry, false)).toBe('./dir/index.js');
  });

  it('throws on unresolvable relative specifiers', () => {
    const dir = createFixtureDir();
    const entry = writeFixtureFile(dir, 'entry.js', "import './missing';\n");

    expect(() => rewriteBuildEsmSpecifiers(dir)).toThrow(/Unable to resolve relative ESM specifier/);
    expect(() => resolveRelativeSpecifier('./missing.js', entry, false)).toThrow(
      /Unable to resolve explicit specifier/,
    );
  });

  it('emits ESM modules that Node.js loads directly after rewriting', () => {
    const dir = createFixtureDir();
    writeFixtureFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFixtureFile(dir, 'helpers/index.js', "export { double } from './double';\n");
    writeFixtureFile(dir, 'helpers/double.js', 'export const double = (n) => n * 2;\n');
    const entry = writeFixtureFile(
      dir,
      'index.js',
      [
        "import { double } from './helpers';",
        'export const run = (n) => double(n);',
      ].join('\n'),
    );

    rewriteBuildEsmSpecifiers(dir);

    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { run } from ${JSON.stringify(pathToFileURL(entry).href)}; console.log(run(21));`,
      ],
      { encoding: 'utf8' },
    );

    expect(output.trim()).toBe('42');
  });
});
