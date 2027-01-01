import {getTs} from './typescript.mjs';
import {bareSpecifier} from './specifiers.mjs';

// Elnor sources are ESM. Without an explicit mode, NodeNext resolution applies
// require conditions and misses packages that export only for import.
export function resolutionMode(sourceFile,literal,options){
  const ts=getTs();
  return sourceFile?ts.getModeForUsageLocation(sourceFile,literal,options):ts.ModuleKind.ESNext;
}
// NodeNext always adds the node condition, so a package listing node before
// browser would give types from a file the browser bundle never loads.
// Package specifiers therefore resolve like the bundler does: import or
// require, browser and default, without node. Typing still follows NodeNext.
// ts: the TypeScript to resolve with, Elnor's unless a host passes its own
// (Elnor's TypeScript plugin resolves a Surface header with the server's).
export function resolveModule(name,containingFile,options,host,mode,ts=getTs()){
  return lookUpModule(name,containingFile,options,host,mode,ts).resolvedModule;
}
// The same lookup, with the places it looked at (failedLookupLocations,
// affectingLocations), as TypeScript gives them.
export function lookUpModule(name,containingFile,options,host,mode,ts=getTs()){
  mode??=ts.ModuleKind.ESNext;
  const resolution=bareSpecifier(name)
    ?{...options,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler}
    :options;
  return ts.resolveModuleName(name,containingFile,resolution,host,undefined,undefined,mode);
}
