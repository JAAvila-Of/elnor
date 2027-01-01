// The single source of every Content Security Policy Elnor sends or records.
// Inputs are normalized origins (see project-file.mjs); this module trusts them.
export const ORIGIN_KINDS=Object.freeze(['script','style','font','image','media','connect']);

// scriptHashes: quoted hashes of inline scripts a page carries, such as its import map.
export function createContentSecurityPolicy({origins={},connectSelf=false,scriptHashes=[]}={}){
  const declared=kind=>origins[kind]??[];
  const self=kind=>["'self'",...declared(kind)].join(' ');
  const connect=[...(connectSelf?["'self'"]:[]),...declared('connect')];
  return [
    "default-src 'none'",
    'script-src '+[self('script'),...scriptHashes].join(' '),
    'style-src '+self('style'),
    'img-src '+self('image'),
    'font-src '+self('font'),
    ...(declared('media').length?['media-src '+declared('media').join(' ')]:[]),
    'connect-src '+(connect.length?connect.join(' '):"'none'"),
    "object-src 'none'","base-uri 'none'","form-action 'none'","frame-ancestors 'none'",
  ].join('; ');
}

// What a page Elnor did not generate must add to its own policy for a build
// to work there, per directive: 'self' for the kinds the build serves itself,
// then the declared origins of each kind, then (in script-src) inline hashes
// such as the import map's. Directives with nothing to add are left out.
const DIRECTIVES=Object.freeze({script:'script-src',style:'style-src',image:'img-src',font:'font-src',media:'media-src',connect:'connect-src'});
export function createPolicyAdditions({origins={},scriptHashes=[],self=[]}={}){
  const additions={};
  for(const kind of ORIGIN_KINDS){
    const sources=[...(self.includes(kind)?["'self'"]:[]),...(origins[kind]??[]),...(kind==='script'?scriptHashes:[])];
    if(sources.length)additions[DIRECTIVES[kind]]=sources;
  }
  return additions;
}
