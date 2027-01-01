import path from 'node:path';
import {getTs} from './typescript.mjs';

const ts = getTs();

export function declaration(route, props) {
  const union = values => values.map(value => JSON.stringify(value)).join(' | ');
  const params = route.params.map(({key, rule}) => key + ': ' + (rule === 'digits' ? 'string' : union(rule)));
  const query = route.query.map(({key, values}) => key + '?: ' + union(values));
  return `type Context = {
    params: Readonly<{${params.join('; ')}}>;
    query: Readonly<{${query.join('; ')}}>;
    signal: AbortSignal;
  };
  type View = {title: string; description: string; props: ${props}};
  declare const brand: unique symbol;
  type Result = View & {readonly [brand]: true};
  type Load = (context: Context) => Result | null | Promise<Result | null>;
  export declare const page: {
    load(handler: Load): Load;
    view(data: View): Result;
  };`;
}

export function loaderOptions() {
  return {strict:true, noEmit:true, types:[], skipLibCheck:true, target:ts.ScriptTarget.ES2022,
    module:ts.ModuleKind.ESNext, noUncheckedSideEffectImports:true};
}

export const resolveLoaderImports = (names, from) => names.map(name => name === './page.js'
    ? {resolvedFileName:path.join(path.dirname(from), 'page.d.ts'), extension:ts.Extension.Dts} : undefined);

export function loaderShapeError(source) {
  const imports = source.statements.filter(ts.isImportDeclaration);
  const valid = source.statements.some(node => ts.isVariableStatement(node) &&
    node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) &&
    node.declarationList.flags & ts.NodeFlags.Const && node.declarationList.declarations.some(d =>
      d.name.getText() === 'load' && d.initializer && ts.isCallExpression(d.initializer) &&
      d.initializer.expression.getText() === 'page.load'));
  if (!valid || imports.length !== 1 || imports[0].moduleSpecifier.text !== './page.js') {
    return 'Import page from "./page.js" and export const load = page.load(...)';
  }
}
