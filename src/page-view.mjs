import {types} from 'node:util';
import {getTs} from './typescript.mjs';
import {sourceKey} from './source-identity.mjs';

function own(value, key) {
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (!field || !Object.hasOwn(field, 'value')) throw Error('Expected a data property: ' + key);
  return field.value;
}

function record(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw Error('Expected a plain record');
}

function text(value, budget) {
  if (typeof value !== 'string' || (budget.units -= value.length) < 0) throw Error('Invalid page text');
  return value;
}

// Compile the public shape once from the checked Surface contract. Never
// enumerate a loader result or hand one of its objects to JSON.stringify.
export function pageView({program, entryFiles}, file) {
  return projectedPageView(program, entryFiles.get(sourceKey(file)));
}

export function projectedPageView(program, file) {
  const ts = getTs();
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  const props = source.statements.find(node => ts.isFunctionDeclaration(node) &&
    node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword))?.parameters[0];
  if (!props) throw Error('Expected a page component');
  const active = new Set();
  let remaining = 4096;
  function compile(type, location) {
    const invalid = () => Error('Unsupported page property: ' + location);
    if (--remaining < 0 || active.size > 32 || active.has(type)) throw invalid();
    if (type.flags === ts.TypeFlags.String) return {type:'string', read:text};
    if (type === checker.getBooleanType() || type.flags === ts.TypeFlags.Number) {
      const kind = type.flags === ts.TypeFlags.Number ? 'number' : 'boolean';
      return {type:kind, read(value) {
        if (typeof value !== kind || (kind === 'number' && !Number.isFinite(value))) throw invalid();
        return value;
      }};
    }
    if (!(type.flags & ts.TypeFlags.Object)) throw invalid();
    active.add(type);
    try {
      if (checker.isArrayType(type)) {
        const child = compile(checker.getTypeArguments(type)[0], location + '[]');
        return {type:'Array<' + child.type + '>', read(value, budget) {
          if (types.isProxy(value) || !Array.isArray(value) || (budget.items -= value.length) < 0) throw invalid();
          const result = [];
          for (let i = 0; i < value.length; i++) result.push(child.read(own(value, i), budget));
          return result;
        }};
      }
      if (checker.getIndexInfosOfType(type).length || type.getCallSignatures().length ||
          type.getConstructSignatures().length) throw invalid();
      const fields = checker.getPropertiesOfType(type).map(field => {
        const key = field.name;
        if (!field.valueDeclaration || !ts.isPropertySignature(field.valueDeclaration) ||
            field.flags & ts.SymbolFlags.Optional || key in Object.prototype || key === 'toJSON' ||
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw Error('Unsupported page field: ' + location + '.' + key);
        const child = checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration);
        return [key, compile(child, location + '.' + key)];
      });
      if (!fields.length && location !== 'props') throw invalid();
      return {
        type:'{' + fields.map(([key, child]) => key + ': ' + child.type).join('; ') + '}',
        read(value, budget) {
          record(value);
          if ((budget.items -= fields.length) < 0) throw invalid();
          const result = Object.create(null);
          for (const [key, child] of fields) result[key] = child.read(own(value, key), budget);
          return result;
        }
      };
    } finally {
      active.delete(type);
    }
  }
  const shape = compile(checker.getTypeAtLocation(props), 'props');
  return {
    props: shape.type,
    project(name, view) {
      record(view);
      const budget = {items:10000, units:1000000};
      return {name, title:text(own(view, 'title'), budget), description:text(own(view, 'description'), budget),
        props:shape.read(own(view, 'props'), budget)};
    }
  };
}
