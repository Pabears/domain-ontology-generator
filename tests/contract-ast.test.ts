import { afterEach, describe, expect, test } from 'bun:test';
import { verifyContract } from '../src/tier0/contract-ast';
import { emitContract } from '../src/tier0/v3';

type DomainModel = Parameters<typeof verifyContract>[1];

// JSON.parse creates an own data property for __proto__ without invoking the
// special object-literal prototype setter.
const model = JSON.parse(
  '{"sdk":"dog.tier0/v3","version":"1","concepts":[],"machines":[],"metadata":{"text":"contract test","nested":{"negative":-12.5,"__proto__":{"value":"data"}}}}',
) as DomainModel;

const literal = JSON.stringify(model).replace(
  '"__proto__":',
  '["__proto__"]:',
);
const standalone = `export const domainModel = ${literal} as const;\n`;
const sentinel = '__contract_ast_side_effect_sentinel__';
const globals = globalThis as unknown as Record<string, unknown>;
const hadSentinel = Object.prototype.hasOwnProperty.call(globals, sentinel);
const originalSentinel = Object.getOwnPropertyDescriptor(globals, sentinel);

afterEach(() => {
  if (hadSentinel && originalSentinel) {
    Object.defineProperty(globals, sentinel, originalSentinel);
  } else {
    delete globals[sentinel];
  }
});

describe('verifyContract', () => {
  test('accepts the emitted self-contained contract', () => {
    expect(() => verifyContract(emitContract(model), model)).not.toThrow();
  });

  test('accepts JSON values, a computed __proto__ data key, and type aliases', () => {
    expect(Object.prototype.hasOwnProperty.call(
      (model as any).metadata.nested,
      '__proto__',
    )).toBe(true);
    expect(() => verifyContract(
      standalone + '\ntype Helper = { readonly value: string };\nexport type Public = Helper | null;\n',
      model,
    )).not.toThrow();
  });

  test('rejects a bare __proto__ property with otherwise identical data', () => {
    expect(literal).toContain('["__proto__"]:');
    const bare = standalone.replace('["__proto__"]:', '"__proto__":');
    expect(() => verifyContract(standalone, model)).not.toThrow();
    expect(() => verifyContract(bare, model)).toThrow();
  });

  test('rejects a different expected snapshot', () => {
    const wrong = JSON.parse(JSON.stringify(model));
    wrong.metadata.nested.negative = -13.5;
    expect(() => verifyContract(standalone, model)).not.toThrow();
    expect(() => verifyContract(standalone, wrong as DomainModel)).toThrow();
  });

  test('does not execute forbidden source', () => {
    Object.defineProperty(globals, sentinel, { value: 0, writable: true, configurable: true });
    const source = standalone + `\n(globalThis as any)[${JSON.stringify(sentinel)}] = 1;\n`;
    expect(() => verifyContract(source, model)).toThrow();
    expect(globals[sentinel]).toBe(0);
  });

  test.each([
    ['expression statement', '\nvoid 0;'],
    ['extra runtime declaration', '\nconst extra = 1;'],
    ['extra export', '\nexport const extra = 1;'],
    ['function declaration', '\nfunction extra() {}'],
    ['class declaration', '\nclass Extra {}'],
    ['ambient declaration', '\ndeclare const extra: string;'],
    ['import declaration', '\nimport type { Extra } from "./extra";'],
    ['type import expression', '\ntype Extra = import("./extra").Extra;'],
    ['export declaration', '\nexport { domainModel };'],
    ['triple-slash path reference', '\n'],
    ['syntax error', '\nconst = ;'],
  ])('rejects %s alongside a valid contract', (name, addition) => {
    const source = name === 'triple-slash path reference'
      ? '/// <reference path="./extra.d.ts" />\n' + standalone
      : standalone + addition;
    expect(() => verifyContract(standalone, model)).not.toThrow();
    expect(() => verifyContract(source, model)).toThrow();
  });

  test('rejects triple-slash type references and ts-nocheck', () => {
    expect(() => verifyContract(standalone, model)).not.toThrow();
    expect(() => verifyContract('/// <reference types="extra" />\n' + standalone, model)).toThrow();
    expect(() => verifyContract('// @ts-nocheck\n' + standalone, model)).toThrow();
  });

  test.each([
    ['call', 'Number(-12.5)'],
    ['arithmetic', '-12 - 0.5'],
    ['identifier', 'undefined'],
    ['parenthesized expression', '(-12.5)'],
    ['non-finite number', '1e999'],
  ])('rejects a %s in the model literal', (_name, replacement) => {
    const source = standalone.replace('-12.5', replacement);
    expect(source).not.toBe(standalone);
    expect(() => verifyContract(standalone, model)).not.toThrow();
    expect(() => verifyContract(source, model)).toThrow();
  });

  test.each([
    ['duplicate property', '"negative":-12.5,"negative":-12.5'],
    ['getter', 'get negative() { return -12.5; }'],
    ['spread', '...{"negative":-12.5}'],
    ['computed key', '["negative"]:-12.5'],
  ])('rejects %s even when its value would match', (_name, replacement) => {
    const source = standalone.replace('"negative":-12.5', replacement);
    expect(source).not.toBe(standalone);
    expect(() => verifyContract(standalone, model)).not.toThrow();
    expect(() => verifyContract(source, model)).toThrow();
  });

  test.each([
    ['let', standalone.replace('export const ', 'export let ')],
    ['var', standalone.replace('export const ', 'export var ')],
    ['unexported const', standalone.replace('export const ', 'const ')],
    ['destructuring', standalone.replace('export const domainModel = ', 'export const { domainModel } = ')],
    ['missing as const', standalone.replace(' as const;', ';')],
  ])('rejects %s for the runtime declaration', (_name, source) => {
    expect(source).not.toBe(standalone);
    expect(() => verifyContract(standalone, model)).not.toThrow();
    expect(() => verifyContract(source, model)).toThrow();
  });
});
