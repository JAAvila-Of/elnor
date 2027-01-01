// How Elnor reads a module specifier, one way for every tool: the planner,
// the classifier, the entry resolver, TypeScript's resolution, the package
// bundler and the editor.

// Whether a specifier is bare, so that it names a package: no path
// (relative, absolute, a Windows drive), none of a package's own #imports,
// and no scheme (node:, https:, data:).
export const bareSpecifier=specifier=>!/^(?:[./\\#]|[a-z][a-z\d+.-]*:)/i.test(specifier);
// The package a bare specifier names and the subpath inside it ("." for the
// package itself): {name, subpath}. Undefined for a specifier that is not
// bare, and for a bare one that names no package ("@scope" alone, or an
// empty part).
export function namedPackage(specifier){
  if(!bareSpecifier(specifier))return undefined;
  const parts=specifier.split('/'),length=specifier.startsWith('@')?2:1;
  if(parts.length<length||parts.slice(0,length).some(part=>!part))return undefined;
  return {name:parts.slice(0,length).join('/'),subpath:parts.length>length?'./'+parts.slice(length).join('/'):'.'};
}
// Whether a package's name is one npm accepts: lower case, with the
// characters of a URL. Elnor packages no other: a name in another case
// names its package only where the file system ignores case.
export const packageName=name=>/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name);
