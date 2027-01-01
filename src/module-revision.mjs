import {createHash} from 'node:crypto';

export const localModuleDirectory = '.elnor-modules/';
export const localModuleFile = /^\.elnor-modules\/[a-f0-9]{64}\.mjs$/;
export const packageDirectory = '.elnor-packages/';
export const packageModuleFile = /^\.elnor-packages\/[A-Za-z0-9_.-]+\.mjs$/;
// Stylesheets, assets and the modules that give an asset's URL.
export const assetDirectory = '.elnor-assets/';
export const assetFile = /^\.elnor-assets\/[A-Za-z0-9_.-]+\.(?:mjs|css|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|bmp|cur)$/;

export function moduleGraphRevision(records) {
  const ordered = [...records].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

export function sharedModuleUrl(revision, file) {
  return `/.elnor/dev/modules/${revision}/${file}`;
}
