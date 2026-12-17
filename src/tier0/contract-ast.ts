import ts from 'typescript';
import { isDeepStrictEqual } from 'node:util';
import { validateModel, type DomainModel } from './v3';

type ParsedSourceFile = ts.SourceFile & { readonly parseDiagnostics: readonly ts.Diagnostic[] };

export function verifyContract(source: string, expected: DomainModel): void {
  function fail(message: string): never { throw new Error(`Invalid contract: ${message}`); }
  const file = ts.createSourceFile('contract.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS) as ParsedSourceFile;
  const diagnostic = file.parseDiagnostics[0];
  if (diagnostic) fail(`syntax error: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`);
  if (file.referencedFiles.length || file.typeReferenceDirectives.length || file.libReferenceDirectives.length || file.hasNoDefaultLib) {
    fail('triple-slash references are not allowed');
  }

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if ((token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) && scanner.getTokenText().includes('@ts-nocheck')) {
      fail('@ts-nocheck is not allowed');
    }
  }

  const checkType = (node: ts.Node): void => {
    if (ts.isImportTypeNode(node)) fail('type imports are not allowed');
    ts.forEachChild(node, checkType);
  };
  const modifiersAre = (node: ts.Node, allowed: readonly ts.SyntaxKind[]): boolean => {
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
    return modifiers.length === allowed.length && modifiers.every((modifier, index) => modifier.kind === allowed[index]);
  };
  const jsonToken = (node: ts.Node): unknown => {
    try { return JSON.parse(node.getText(file)) as unknown; }
    catch { return fail(`invalid JSON literal at position ${node.getStart(file)}`); }
  };
  const decode = (node: ts.Expression): unknown => {
    if (ts.isStringLiteral(node)) return jsonToken(node);
    if (ts.isNumericLiteral(node)) {
      const value = jsonToken(node);
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('number must be finite');
      return value;
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
      const value = jsonToken(node);
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('number must be finite');
      return value;
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(element => {
      if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) fail('array elements must be JSON literals');
      return decode(element as ts.Expression);
    });
    if (ts.isObjectLiteralExpression(node)) {
      const entries: [string, unknown][] = [];
      const seen = new Set<string>();
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property)) fail('object properties must be data properties');
        const assignment = property as ts.PropertyAssignment;
        let key: string;
        if (ts.isComputedPropertyName(assignment.name)) {
          const expression = assignment.name.expression;
          if (!ts.isStringLiteral(expression) || jsonToken(expression) !== '__proto__') fail('computed property is not allowed');
          key = '__proto__';
        } else {
          if (!ts.isStringLiteral(assignment.name)) fail('object keys must be JSON strings');
          const value = jsonToken(assignment.name);
          if (typeof value !== 'string') return fail('object key must be a string');
          key = value;
          if (key === '__proto__') fail('bare __proto__ is not allowed');
        }
        if (seen.has(key)) fail(`duplicate property ${key}`);
        seen.add(key);
        entries.push([key, decode(assignment.initializer)]);
      }
      return Object.fromEntries(entries);
    }
    return fail(`expression is not a JSON literal at position ${node.getStart(file)}`);
  };

  let actual: unknown;
  let found = false;
  for (const statement of file.statements) {
    if (ts.isTypeAliasDeclaration(statement)) {
      if (!modifiersAre(statement, []) && !modifiersAre(statement, [ts.SyntaxKind.ExportKeyword])) fail('invalid type alias modifiers');
      checkType(statement);
      continue;
    }
    if (!ts.isVariableStatement(statement) || !modifiersAre(statement, [ts.SyntaxKind.ExportKeyword])) fail('only exported const domainModel and type aliases are allowed');
    const variable = statement as ts.VariableStatement;
    const flags = variable.declarationList.flags;
    if ((flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const || (flags & ts.NodeFlags.Using) !== 0 || variable.declarationList.declarations.length !== 1 || found) {
      fail('exactly one non-ambient const declaration is required');
    }
    const declaration = variable.declarationList.declarations[0];
    if (!declaration || !ts.isIdentifier(declaration.name) || declaration.name.text !== 'domainModel' || declaration.type || declaration.exclamationToken || !declaration.initializer || !ts.isAsExpression(declaration.initializer)) {
      fail('expected domainModel = <literal> as const');
    }
    const assertion = declaration.initializer as ts.AsExpression;
    if (!ts.isTypeReferenceNode(assertion.type) || !ts.isIdentifier(assertion.type.typeName) || assertion.type.typeName.text !== 'const' || assertion.type.typeArguments) fail('expected as const');
    actual = decode(assertion.expression);
    found = true;
  }
  if (!found) fail('missing exported domainModel');
  if (!isDeepStrictEqual(actual, validateModel(expected))) fail('domainModel does not match expected model');
}
