import {fileURLToPath} from 'node:url';
import {getTs} from './typescript.mjs';

// The modules Elnor types a stylesheet and an asset import with: a
// stylesheet has no bindings, and an asset's default export is the file's
// URL. They are no ambient declarations (declare module "*.svg"), which
// would merge with a project's own for the same pattern, by the order of
// the program's files and under its skipLibCheck, both of which differ
// between check:project and an editor's TypeScript. Each tool's resolution
// gives them instead (assetResolution), so a project's own declaration of
// such a pattern changes nothing, in any tool. Each is there as an ES
// module and as a CommonJS one (.d.mts, .d.cts), for an import and for a
// require(): an ambient module had no format, and the default export of a
// module in the other format would not be the URL.
const declaration=name=>fileURLToPath(new URL(`./${name}`,import.meta.url));
const formats=name=>Object.freeze({import:declaration(`${name}.d.mts`),require:declaration(`${name}.d.cts`)});
export const ASSET_MODULES=Object.freeze({stylesheet:formats('stylesheet-module'),asset:formats('asset-module')});
// The files of ASSET_MODULES, for whoever ships or looks for them.
export const ASSET_MODULE_FILES=Object.freeze(Object.values(ASSET_MODULES).flatMap(Object.values));
// An extension counts in any case (./Logo.SVG), as the planner reads it
// (module-plan.mjs) and as a file system that ignores case finds the file.
const assetModule=specifier=>/\.css$/i.test(specifier)?ASSET_MODULES.stylesheet
  :/\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico|woff|woff2|ttf|otf)$/i.test(specifier)?ASSET_MODULES.asset:undefined;
// Which of them types a specifier: 'stylesheet', 'asset' or undefined.
export const assetModuleKind=specifier=>{const module=assetModule(specifier);return module&&(module===ASSET_MODULES.stylesheet?'stylesheet':'asset');};
// Which of them a text names, as TypeScript names a module in a message: by
// its path without the extension.
const named=file=>file.replaceAll('\\','/').replace(/\.d\.[cm]ts$/,'').toLowerCase();
export function assetModuleNamed(text){
  const lower=text.toLowerCase();
  for(const [kind,module] of Object.entries(ASSET_MODULES))if(Object.values(module).some(file=>lower.includes(named(file))))return kind;
}
// What ELN-ASSET-IMPORT says of bindings a stylesheet or an asset does not
// have, naming the specifier where one is known.
export const assetBindingMessage=(kind,specifier)=>kind==='stylesheet'
  ?`A stylesheet import has no bindings${specifier===undefined?'':`; write import ${JSON.stringify(specifier)}`}`
  :`An asset import gives its URL as the default export only${specifier===undefined?'':`: '${specifier}'`}`;
// What a stylesheet or asset specifier resolves to: Elnor's module for it,
// whether the file is there or not, which is the planner's to tell, in
// place of TypeScript's own resolution (found) where that is:
// - none;
// - a declaration file, in whatever form the options in force let
//   TypeScript reach one (style.d.css.ts under allowArbitraryExtensions,
//   style.css.d.ts where the resolution adds extensions, as a bundler's
//   does): told by the resolution itself, whose extension is a
//   declaration's, never by the file's name;
// - for a relative path, any other file (a module named style.css.ts):
//   the build takes the file the path names, a stylesheet or an asset.
// What TypeScript reaches depends on a tsconfig, which an editor's server
// has and Elnor's profile is not: typed from it, the import would have
// bindings in the editor that check:project and the build do not give it.
// Undefined for any other specifier, and for a package's path that
// TypeScript resolved to a module, which the bundler classifies by the file
// it runs at. mode: the import's resolution mode (a require() takes the
// CommonJS module). ts: whose enums to use.
const declared=found=>typeof found.extension==='string'&&found.extension.startsWith('.d.');
export function assetResolution(specifier,mode,ts=getTs(),found){
  const module=assetModule(specifier);
  if(!module||found&&!declared(found)&&!/^\.\.?\//.test(specifier))return undefined;
  const required=mode===ts.ModuleKind.CommonJS;
  return {resolvedFileName:(required?module.require:module.import).replaceAll('\\','/'),extension:required?ts.Extension.Dcts:ts.Extension.Dmts,isExternalLibraryImport:false};
}

// Deliberately fixed: no tsconfig discovery, extends, plugins or user overrides.
// Return fresh options so a consumer cannot alter another service's contract.
// ts: whose enums to use, Elnor's TypeScript unless a host passes its own.
export function createTypeScriptOptions(ts=getTs()){
  return {
    strict:true, noEmit:true, skipLibCheck:true, types:[],
    allowJs:true, allowImportingTsExtensions:true,
    module:ts.ModuleKind.NodeNext, moduleResolution:ts.ModuleResolutionKind.NodeNext,
    // Types and bundled packages resolve with the same conditions: elnor for libraries that ship Surface sources, then browser.
    customConditions:['elnor','browser'],
    target:ts.ScriptTarget.ES2022,
  };
}

// Packaging resolves with the same module rules, but owns its emit policy.
export function createModuleResolutionOptions(){
  const {module,moduleResolution,target,allowJs,allowImportingTsExtensions,customConditions}=createTypeScriptOptions();
  return {module,moduleResolution,target,allowJs,allowImportingTsExtensions,customConditions};
}

export function describeTypeScriptConfiguration(){
  const ts=getTs();
  const options=createTypeScriptOptions();
  return {
    profile:'elnor-browser-v2', typeScriptVersion:ts.version,
    configPolicy:'tsconfig.json, extends, project references and compiler plugins are not loaded',
    compilerOptions:{...options,module:ts.ModuleKind[options.module],
      moduleResolution:ts.ModuleResolutionKind[options.moduleResolution],target:ts.ScriptTarget[options.target]},
    rootFiles:'Surface import graph and explicitly owned editor buffers; no tsconfig include/files discovery',
    emitPolicy:'ESM with ES2022 target; runtime dependencies must satisfy the local ESM packaging contract',
  };
}
