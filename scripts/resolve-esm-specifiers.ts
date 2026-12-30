import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import ts from 'typescript';

const EXPLICIT_EXT_PATTERN = /\.(?:[cm]?js|json|node)$/;

interface SpecifierEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface FileRewriteResult {
  changed: boolean;
  rewrittenCount: number;
}

export interface BuildRewriteSummary {
  filesScanned: number;
  filesModified: number;
  specifiersRewritten: number;
}

function isFile(filePath: string): boolean {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  );
}

function hasExplicitTarget(specifier: string, baseDir: string, isDeclarationFile: boolean): boolean {
  const target = resolve(baseDir, specifier);
  if (isFile(target)) {
    return true;
  }

  if (isDeclarationFile) {
    if (specifier.endsWith('.js') && isFile(target.slice(0, -3) + '.d.ts')) {
      return true;
    }
    if (specifier.endsWith('.mjs') && isFile(target.slice(0, -4) + '.d.mts')) {
      return true;
    }
    if (specifier.endsWith('.cjs') && isFile(target.slice(0, -4) + '.d.cts')) {
      return true;
    }
  }

  return false;
}

export function resolveRelativeSpecifier(
  specifier: string,
  filePath: string,
  isDeclarationFile: boolean,
): string {
  if (!isRelativeSpecifier(specifier)) {
    return specifier;
  }

  const baseDir = dirname(filePath);

  if (EXPLICIT_EXT_PATTERN.test(specifier)) {
    if (!hasExplicitTarget(specifier, baseDir, isDeclarationFile)) {
      throw new Error(`Unable to resolve explicit specifier "${specifier}" from "${filePath}"`);
    }
    return specifier;
  }

  const normalized = specifier.replace(/\/+$/, '') || '.';
  const target = resolve(baseDir, normalized);

  const fileMatches = isDeclarationFile
    ? isFile(`${target}.js`) || isFile(`${target}.d.ts`)
    : isFile(`${target}.js`);
  if (fileMatches) {
    return `${normalized}.js`;
  }

  const indexMatches = isDeclarationFile
    ? isFile(join(target, 'index.js')) || isFile(join(target, 'index.d.ts'))
    : isFile(join(target, 'index.js'));
  if (indexMatches) {
    return `${normalized}/index.js`;
  }

  throw new Error(`Unable to resolve relative ESM specifier "${specifier}" from "${filePath}"`);
}

function collectSpecifierNodes(sourceFile: ts.SourceFile): ts.StringLiteral[] {
  const literals: ts.StringLiteral[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      literals.push(node.moduleSpecifier);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      literals.push(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      literals.push(node.arguments[0]);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      literals.push(node.argument.literal);
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      literals.push(node.expression);
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return literals;
}

export function rewriteFileSpecifiers(filePath: string): FileRewriteResult {
  const isDeclarationFile = filePath.endsWith('.d.ts');
  const content = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const literals = collectSpecifierNodes(sourceFile);

  const edits: SpecifierEdit[] = [];
  for (const literal of literals) {
    const resolved = resolveRelativeSpecifier(literal.text, filePath, isDeclarationFile);
    if (resolved !== literal.text) {
      const start = literal.getStart(sourceFile);
      const end = literal.getEnd();
      const quote = content[start] === '"' ? '"' : "'";
      edits.push({
        start,
        end,
        replacement: `${quote}${resolved}${quote}`,
      });
    }
  }

  if (edits.length === 0) {
    return { changed: false, rewrittenCount: 0 };
  }

  edits.sort((a, b) => b.start - a.start);
  let nextContent = content;
  for (const edit of edits) {
    nextContent = nextContent.slice(0, edit.start) + edit.replacement + nextContent.slice(edit.end);
  }

  writeFileSync(filePath, nextContent, 'utf8');
  return { changed: true, rewrittenCount: edits.length };
}

function collectBuildFiles(dirPath: string): string[] {
  const results: string[] = [];
  const entries = readdirSync(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectBuildFiles(fullPath));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.d.ts')) {
      results.push(fullPath);
    }
  }

  return results;
}

export function rewriteBuildEsmSpecifiers(buildDir: string): BuildRewriteSummary {
  const files = collectBuildFiles(buildDir);
  let filesModified = 0;
  let specifiersRewritten = 0;

  for (const filePath of files) {
    const result = rewriteFileSpecifiers(filePath);
    if (result.changed) {
      filesModified++;
      specifiersRewritten += result.rewrittenCount;
    }
  }

  return {
    filesScanned: files.length,
    filesModified,
    specifiersRewritten,
  };
}
