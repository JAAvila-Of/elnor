import {pageHeader} from './parser.mjs';

function pageError(file, message) {
  return Object.assign(Error(file + ': ' + message), {code:'ELN-PAGE', file});
}

// Only public, finite strings and decimal identifiers cross into link code.
// Neither server imports nor executable validators belong in this module.
function segmentRule(types, type, file) {
  const rule = Object.hasOwn(types, type) && types[type];
  if (rule === 'digits') return rule;
  if (!Array.isArray(rule) || !rule.length || [...rule].some(value =>
    typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value))) {
    throw pageError(file, 'Unknown or invalid page segment type: ' + type);
  }
  return [...rule];
}

function accepts(rule, value) {
  return rule === 'digits' ? /^[0-9]+$/.test(value) : rule.includes(value);
}

function match(tree, pathname, search) {
  if (!pathname.startsWith('/')) return;
  const parts = pathname.slice(1).split('/');
  const params = {}, query = {};
  let route = tree;
  for (let i = 0; i < parts.length;) {
    route = route.children.get(parts[i++]);
    if (!route) return;
    for (const {key, rule} of route.segments) {
      if (i === parts.length || !accepts(rule, parts[i])) return;
      params[key] = parts[i++];
    }
  }
  for (const [key, value] of new URLSearchParams(search)) {
    const field = route.query.find(item => item.key === key);
    if (!field || Object.hasOwn(query, key) || !field.values.includes(value)) return;
    query[key] = value;
  }
  return {name: route.name, file: route.file, params, query};
}

// Generate a regular TypeScript module for the existing module planner.
// Each builder uses literal separators and checks values even for JS callers.
function emitLink(route, index) {
  const params = route.parts.filter(part => typeof part !== 'string');
  const input = params.length === 1 ? 'string' : '{' + params.map(p => p.key + ': string').join(', ') + '}';
  const args = params.length ? ['params: ' + input] : [];
  const lines = [];
  if (route.query.length) {
    const fields = route.query.map(({key, values}) => key + '?: ' + values.map(v => JSON.stringify(v)).join(' | '));
    args.push('query: {' + fields.join(', ') + '} = {}');
  }
  const chunks = route.parts.map(part => {
    if (typeof part === 'string') return JSON.stringify(part);
    const local = 'p' + lines.length;
    lines.push('const ' + local + ' = params' + (params.length === 1 ? '' : '.' + part.key) + ';');
    const condition = part.rule === 'digits' ? '/^[0-9]+$/.test(' + local + ')'
      : JSON.stringify(part.rule) + '.includes(' + local + ')';
    lines.push('if (typeof ' + local + ' !== "string" || !' + condition + ') throw new TypeError("Invalid ' + part.key + '");');
    return local;
  });
  lines.push('const url = "/" + ' + chunks.join(' + "/" + ') + ';');
  if (route.query.length) {
    lines.push('const search = new URLSearchParams();');
    lines.push('for (const key of Object.keys(query)) {', '  switch (key) {');
    for (const {key, values} of route.query) {
      lines.push('    case "' + key + '": {',
        '      const value = query.' + key + ';',
        '      if (value === undefined) break;',
        '      if (!' + JSON.stringify(values) + '.includes(value)) throw new TypeError("Invalid ' + key + '");',
        '      search.set(key, value);', '      break;', '    }');
    }
    lines.push('    default: throw new TypeError("Unknown query field");', '  }', '}',
      'const suffix = search.toString();', 'return local(suffix ? url + "?" + suffix : url);');
  } else lines.push('return local(url);');
  return 'function link' + index + '(' + args.join(', ') + ') {\n  ' +
    lines.join('\n  ') + '\n}\nexport {link' + index + ' as ' + route.name + '};\n';
}

// Keys are relative to the pages directory. The caller supplies the same
// source snapshot to the compiler or editor, including any unsaved buffers.
export function compilePageRoutes(sources, types = {}) {
  const folders = new Map(), names = new Set();
  for (const [file, source] of sources) {
    if (!/^(?:[a-z]+\/)+index\.eln$/.test(file)) throw pageError(file, 'Invalid page path');
    // A body edit does not affect destinations. The normal Surface parser
    // checks the component name and body when the page itself is checked.
    let page;
    try { page = pageHeader(source); }
    catch (error) { throw Object.assign(error, {file}); }
    if (!page) throw pageError(file, 'missing page declaration');
    // export * omits default. A callable then turns an imported namespace into a thenable.
    if (names.has(page.name) || page.name === 'default' || page.name === 'then' || page.name in Object.prototype) {
      throw pageError(file, 'duplicate or reserved page name ' + page.name + ', choose another page name');
    }
    names.add(page.name);
    folders.set(file.slice(0, -'/index.eln'.length), {...page, file});
  }
  const routes = [];
  const tree = {children: new Map(), parts: [], keys: new Set()};
  const nodes = new Map([['', tree]]);
  for (const folder of [...folders.keys()].sort()) {
    const page = folders.get(folder);
    const path = folder.split('/');
    const segment = path.pop();
    const parent = nodes.get(path.join('/'));
    if (!parent) throw pageError(page.file, 'Missing parent page: ' + path.join('/'));
    const keys = new Set(parent.keys);
    for (const {key} of [...page.params, ...page.query]) {
      if (keys.has(key)) throw pageError(page.file, 'inherited field ' + key);
      keys.add(key);
    }
    const segments = page.params.map(({key, type}) => ({key, rule: segmentRule(types, type, page.file)}));
    const parts = [...parent.parts, segment, ...segments];
    const route = {...page, parts, keys, segments, children:new Map()};
    parent.children.set(segment, route);
    nodes.set(folder, route);
    routes.push(route);
  }
  // Emit one implementation for the whole tree. Each page imports its
  // adjacent facade, so moving a page never changes its import depth.
  const paths = `function local(path: string) {
  return {href: path as string & {readonly __elnorLocalPath: true}} as const;
}
` + routes.map(emitLink).join('\n');
  const modules = new Map([['paths.ts', paths]]);
  for (const folder of folders.keys()) {
    modules.set(folder + '/paths.ts', 'export * from "../paths.js";\n');
  }
  return {
    modules,
    contracts: new Map(routes.map(route => [route.file, {
      name: route.name,
      params: route.parts.filter(part => typeof part !== 'string').map(({key, rule}) => ({key, rule})),
      query: route.query
    }])),
    match: (pathname, search = '') => match(tree, pathname, search)
  };
}
