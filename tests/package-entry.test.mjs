import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import {packageEntry,ENTRY_MODES} from '../src/package-entry.mjs';
import {removeLink} from './file-system-fixture.mjs';

// Elnor's resolver of an ordinary package's entry (src/package-entry.mjs)
// against esbuild's own resolution, with the options the build gives it
// (src/package-bundle-worker.mjs): over a matrix of layouts and both modes,
// Elnor must find the file esbuild finds and refuse exactly what esbuild
// cannot resolve. The build hands esbuild Elnor's file, so this is what
// keeps that from refusing or changing anything esbuild would resolve.
// One difference is deliberate: where esbuild resolves a specifier to a
// file outside the package's own directory (escapes, below), Elnor refuses
// it. No package needs a file of another's, and a path that climbs out of
// one is refused rather than bundled.
const json=value=>JSON.stringify(value);
const layouts={
  'app/node_modules/okpkg':{'package.json':json({name:'okpkg',main:'./index.js',types:'./index.d.ts'}),'index.js':'export const x=1;'},
  'app/node_modules/@types/ghost':{'package.json':json({name:'@types/ghost',types:'index.d.ts'}),'index.d.ts':'export declare const x:number;'},
  'app/node_modules/bmap':{'package.json':json({name:'bmap',main:'./index.js',browser:{'./index.js':'./missing.js'}}),'index.js':'export const x=1;'},
  'app/node_modules/bmapok':{'package.json':json({name:'bmapok',main:'./index.js',browser:{'./index.js':'./browser.js'}}),'index.js':'export const x=1;','browser.js':'export const x=2;'},
  'app/node_modules/bmapnoext':{'package.json':json({name:'bmapnoext',main:'./index.js',browser:{'./index':'./browser.js'}}),'index.js':'export const x=1;','browser.js':'export const x=2;'},
  'app/node_modules/bmapresolved':{'package.json':json({name:'bmapresolved',main:'./index',browser:{'./index.js':'./browser.js'}}),'index.js':'','browser.js':''},
  'app/node_modules/bmapbare':{'package.json':json({name:'bmapbare',main:'./index.js',browser:{'index.js':'./browser.js'}}),'index.js':'','browser.js':''},
  'app/node_modules/bmapexports':{'package.json':json({name:'bmapexports',exports:{'.':'./index.js'},browser:{'./index.js':'./browser.js'}}),'index.js':'','browser.js':''},
  'app/node_modules/bmapsub':{'package.json':json({name:'bmapsub',browser:{'./sub.js':'./subb.js'}}),'sub.js':'','subb.js':''},
  'app/node_modules/bmapfalse':{'package.json':json({name:'bmapfalse',main:'./index.js',browser:{'./index.js':false}}),'index.js':'export const x=1;'},
  'app/node_modules/bmapdep':{'package.json':json({name:'bmapdep',main:'./index.js',browser:{fs:false}}),'index.js':'export const x=1;'},
  'app/node_modules/bstring':{'package.json':json({name:'bstring',main:'./index.js',browser:'./browser.js'}),'index.js':'export const x=1;','browser.js':'export const x=2;'},
  'app/node_modules/bstringmissing':{'package.json':json({name:'bstringmissing',main:'./index.js',browser:'./missing.js'}),'index.js':'export const x=1;'},
  'app/node_modules/nested':{'package.json':json({name:'nested',main:'./lib'}),'lib/package.json':json({main:'./nope.js'})},
  'app/node_modules/nestedok':{'package.json':json({name:'nestedok',main:'./lib'}),'lib/package.json':json({main:'./real.js'}),'lib/real.js':'export const x=1;'},
  'app/node_modules/nestedindex':{'package.json':json({name:'nestedindex',main:'./lib'}),'lib/package.json':json({main:'./nope.js'}),'lib/index.js':'export const x=1;'},
  'app/node_modules/maindir':{'package.json':json({name:'maindir',main:'./lib'}),'lib/index.js':'export const x=1;'},
  'app/node_modules/nomani':{'index.d.ts':'export declare const x:number;'},
  'app/node_modules/nomanijs':{'index.js':'export const x=1;'},
  'app/node_modules/twin':{'package.json':json({name:'twin',exports:{'.':{types:'./index.d.ts',default:'./dist/index.js'}}}),'dist/index.ts':'export const x=1;'},
  'app/node_modules/twinmain':{'package.json':json({name:'twinmain',main:'./dist/index.js'}),'dist/index.ts':'export const x=1;'},
  // Every TypeScript twin esbuild reads for a JavaScript path: .js and .jsx
  // as .ts or .tsx, .mjs as .mts, .cjs as .cts; .ts first where both are
  // there, and the JavaScript file itself first where it is there.
  'app/node_modules/twintsx':{'package.json':json({name:'twintsx',exports:{'.':'./dist/main.js'}}),'dist/main.tsx':''},
  'app/node_modules/twintsxmain':{'package.json':json({name:'twintsxmain',main:'./dist/main.js'}),'dist/main.tsx':''},
  'app/node_modules/twinjsx':{'package.json':json({name:'twinjsx',main:'./lib/main.jsx'}),'lib/main.ts':''},
  'app/node_modules/twinjsxexports':{'package.json':json({name:'twinjsxexports',exports:'./lib/main.jsx'}),'lib/main.tsx':''},
  'app/node_modules/twinmjs':{'package.json':json({name:'twinmjs',exports:{'.':'./lib/main.mjs'}}),'lib/main.mts':''},
  'app/node_modules/twinmjsmain':{'package.json':json({name:'twinmjsmain',main:'./lib/main.mjs'}),'lib/main.mts':''},
  'app/node_modules/twinmjsts':{'package.json':json({name:'twinmjsts',main:'./lib/main.mjs'}),'lib/main.ts':''},
  'app/node_modules/twincjs':{'package.json':json({name:'twincjs',main:'./lib/main.cjs'}),'lib/main.cts':''},
  'app/node_modules/twincjsexports':{'package.json':json({name:'twincjsexports',exports:'./lib/main.cjs'}),'lib/main.cts':''},
  'app/node_modules/twinorder':{'package.json':json({name:'twinorder',main:'./lib/main.js'}),'lib/main.ts':'','lib/main.tsx':''},
  'app/node_modules/twinorderexports':{'package.json':json({name:'twinorderexports',exports:'./lib/main.js'}),'lib/main.ts':'','lib/main.tsx':''},
  'app/node_modules/twinjsfirst':{'package.json':json({name:'twinjsfirst',main:'./lib/main.js'}),'lib/main.js':'','lib/main.ts':''},
  'app/node_modules/twinpattern':{'package.json':json({name:'twinpattern',exports:{'./*':'./lib/*.js'}}),'lib/a.tsx':''},
  'app/node_modules/prodfirst':{'package.json':json({name:'prodfirst',exports:{'.':{production:'./missing.js',default:'./index.js'}}}),'index.js':'export const x=1;'},
  'app/node_modules/devfirst':{'package.json':json({name:'devfirst',exports:{'.':{development:'./missing.js',default:'./index.js'}}}),'index.js':'export const x=1;'},
  'app/node_modules/modes':{'package.json':json({name:'modes',exports:{'.':{development:'./dev.js',production:'./prod.js',default:'./index.js'}}}),'dev.js':'','prod.js':'','index.js':''},
  'app/node_modules/typesonly':{'package.json':json({name:'typesonly',types:'./index.d.ts'}),'index.d.ts':'export declare const x:number;'},
  'app/node_modules/typesexports':{'package.json':json({name:'typesexports',exports:{'.':{types:'./index.d.ts'}}}),'index.d.ts':''},
  'app/node_modules/modulecond':{'package.json':json({name:'modulecond',exports:{'.':{module:'./m.js',default:'./missing.js'}}}),'m.js':''},
  'app/node_modules/mainmissing':{'package.json':json({name:'mainmissing',main:'./missing.js',module:'./m.js'}),'m.js':''},
  'app/node_modules/mainmissingindex':{'package.json':json({name:'mainmissingindex',main:'./missing.js'}),'index.js':''},
  'app/node_modules/mainnoext':{'package.json':json({name:'mainnoext',main:'./lib/main'}),'lib/main.js':''},
  'app/node_modules/exportsnoext':{'package.json':json({name:'exportsnoext',exports:{'.':'./src/index'}}),'src/index.ts':''},
  'app/node_modules/subfiles':{'package.json':json({name:'subfiles'}),'sub.js':'','dir/index.js':'','data.json':'{}','style.css':'p{}','logo.svg':'<svg/>',
    'dist/socket.io.d.ts':'export declare const x:number;','twin.tsx':'','mtwin.mts':'',
    'withmani/package.json':json({main:'./real.js'}),'withmani/real.js':'','withmanimissing/package.json':json({main:'./nope.js'}),'withmanimissing/index.js':''},
  'app/node_modules/pattern':{'package.json':json({name:'pattern',exports:{'./*':'./lib/*.js'}}),'lib/a.js':''},
  // The deprecated folder mapping ("./": "./"), which esbuild still reads:
  // the subpath is appended to the target, then read as a file with its
  // extensions or a directory; it competes with patterns by the length of
  // what it matches.
  'app/node_modules/folder':{'package.json':json({name:'folder',exports:{'./':'./'}}),'a.js':'','lib/b.js':'','lib/index.js':'','lib/c/package.json':json({main:'./main.js'}),'lib/c/main.js':''},
  'app/node_modules/foldersub':{'package.json':json({name:'foldersub',exports:{'.':'./dist/index.js','./sub/':'./dist/'}}),'dist/index.js':'','dist/x.js':'','dist/t.tsx':''},
  'app/node_modules/foldermix':{'package.json':json({name:'foldermix',exports:{'./*':'./star/*','./lib/':'./folder/'}}),'star/lib/x.js':'','folder/x.js':''},
  'app/node_modules/foldermixlong':{'package.json':json({name:'foldermixlong',exports:{'./lib/x/*':'./star/*','./lib/':'./folder/'}}),'star/y.js':'','folder/x/y.js':''},
  'app/node_modules/foldertie':{'package.json':json({name:'foldertie',exports:{'./lib/':'./folder/','./lib/*':'./star/*'}}),'star/x.js':'','folder/x.js':''},
  'app/node_modules/foldertiereversed':{'package.json':json({name:'foldertiereversed',exports:{'./lib/*':'./star/*','./lib/':'./folder/'}}),'star/x.js':'','folder/x.js':''},
  'app/node_modules/folderlong':{'package.json':json({name:'folderlong',exports:{'./':'./a/','./lib/':'./b/'}}),'a/lib/x.js':'','b/x.js':''},
  'app/node_modules/folderequal':{'package.json':json({name:'folderequal',exports:{'./lib/a/':'./f/','./lib/a*':'./p/*'}}),'f/y.js':'','p/y.js':''},
  'app/node_modules/folderequalreversed':{'package.json':json({name:'folderequalreversed',exports:{'./lib/a*':'./p/*','./lib/a/':'./f/'}}),'f/y.js':'','p/y.js':''},
  'app/node_modules/folderbad':{'package.json':json({name:'folderbad',exports:{'./sub/':'./x'}}),'xa.js':'','x/a.js':''},
  'app/node_modules/foldercond':{'package.json':json({name:'foldercond',exports:{'./':{node:'./n/',browser:'./b/',default:'./d/'}}}),'b/a.js':'','d/a.js':'','n/a.js':''},
  'app/node_modules/foldernull':{'package.json':json({name:'foldernull',exports:{'./':'./','./private/':null}}),'a.js':'','private/a.js':''},
  // Every form of a folder mapping and of a pattern as esbuild reads it: a
  // folder key is never matched whole (the key itself reads its target as a
  // file or a directory); a folder target without its "/" stops an array; a
  // ".", ".." or "node_modules" segment is refused only after the first
  // segment, of the target or of what the subpath adds, and an empty one
  // never; the path is percent-decoded, and an encoded "/" refused.
  'app/node_modules/fpat':{'package.json':json({name:'fpat',exports:{'./*':'./lib/*.js'}}),'lib/a.js':'','lib/node_modules/x.js':'','lib/b/c.js':'','lib/x/NODE_MODULES/y.js':'','lib/sp ace.js':'','a.js':''},
  'app/node_modules/fpatarray':{'package.json':json({name:'fpatarray',exports:{'./*':['./x','./y/*.js']}}),'y/a.js':'','x':''},
  'app/node_modules/fplain':{'package.json':json({name:'fplain'}),'sub.js':'','node_modules/y.js':'','d/e.js':''},
  'app/node_modules/froot':{'package.json':json({name:'froot',exports:{'./':'./'}}),'index.js':'','a.js':''},
  'app/node_modules/farray':{'package.json':json({name:'farray',exports:{'./sub/':['./x','./y/']}}),'y/a.js':'','xa.js':'','x/a.js':''},
  'app/node_modules/farrayskip':{'package.json':json({name:'farrayskip',exports:{'./sub/':['../x/','./y/']}}),'y/a.js':''},
  'app/node_modules/fnoslash':{'package.json':json({name:'fnoslash',exports:{'./sub/':'./x'}}),'x.js':''},
  'app/node_modules/fkey':{'package.json':json({name:'fkey',exports:{'./sub/':'./dist/'}}),'dist/index.js':''},
  'app/node_modules/fexact':{'package.json':json({name:'fexact',exports:{'./sub/':'./dist/','./sub/a.js':'./other.js'}}),'dist/a.js':'','other.js':''},
  'app/node_modules/fsegments':{'package.json':json({name:'fsegments',exports:{'./sub/':'./dist/'}}),'dist/a.js':'','dist/b/c.js':'','sub/a.js':'','dist/node_modules/a.js':''},
  'app/node_modules/fnested':{'package.json':json({name:'fnested',exports:{'./sub/':'./dist/','./sub/x/':'./other/'}}),'other/a.js':'','dist/x/a.js':''},
  'app/node_modules/fdouble':{'package.json':json({name:'fdouble',exports:{'./sub/':'./dist//'}}),'dist/a.js':''},
  'app/node_modules/fup':{'package.json':json({name:'fup',exports:{'./sub/':'./'}}),'a.js':''},
  'app/node_modules/fcondnull':{'package.json':json({name:'fcondnull',exports:{'./sub/':{import:'./dist/',default:null}}}),'dist/a.js':''},
  'app/node_modules/ftargets':{'package.json':json({name:'ftargets',exports:{'.':'./node_modules/x.js','./d':'./a/./b.js','./e':'./a/../b.js','./f':'../out.js','./g':'./a//b.js',
    './h':'./a%20b.js','./i':'./a%2fb.js','./j':'./%zz.js','./l':'./a/%2e%2e/b.js'}}),'node_modules/x.js':'','a/b.js':'','b.js':'','a b.js':''},
  'app/node_modules/ftargetcase':{'package.json':json({name:'ftargetcase',exports:{'.':'./NODE_MODULES/x.js'}}),'NODE_MODULES/x.js':''},
  // A folder mapping that reads the package's own directory, which esbuild
  // refuses, against one that reads another directory, its package.json
  // included.
  'app/node_modules/gdist':{'package.json':json({name:'gdist',exports:{'./':'./dist/'}}),'dist/index.js':''},
  'app/node_modules/gselfroot':{'package.json':json({name:'gselfroot',exports:{'./sub/':'./'}}),'index.js':''},
  'app/node_modules/gself':{'package.json':json({name:'gself',exports:{'./':'./'}}),'index.js':''},
  'app/node_modules/gselfmain':{'package.json':json({name:'gselfmain',main:'./m.js',browser:'./b.js',exports:{'./sub/':'./'}}),'m.js':'','b.js':'','index.js':''},
  'app/node_modules/gnoslashdir':{'package.json':json({name:'gnoslashdir',exports:{'./sub/':'./dist'}}),'dist/index.js':''},
  'app/node_modules/gfileoverdir':{'package.json':json({name:'gfileoverdir',exports:{'./sub/':'./dist/'}}),'dist.js':'','dist/index.js':''},
  'app/node_modules/gfile':{'package.json':json({name:'gfile',exports:{'./sub/':'./dist/x'}}),'dist/x.js':''},
  'app/node_modules/gstar':{'package.json':json({name:'gstar',exports:{'./*':'./lib/*'}}),'lib/index.js':''},
  'app/node_modules/ginnerexports':{'package.json':json({name:'ginnerexports',exports:{'./sub/':'./dist/'}}),'dist/package.json':json({exports:{'.':'./x.js'}}),'dist/index.js':'','dist/x.js':''},
  'app/node_modules/ginnermain':{'package.json':json({name:'ginnermain',exports:{'./sub/':'./dist/'}}),'dist/package.json':json({name:'inner',exports:{'.':'./x.js'},main:'./m.js'}),'dist/index.js':'','dist/x.js':'','dist/m.js':''},
  'app/node_modules/gup':{'package.json':json({name:'gup',exports:{'./sub/':'./dist/'}}),'dist/a.js':'','dist/index.js':'','index.js':''},
  'app/node_modules/gplain':{'package.json':json({name:'gplain',main:'./m.js'}),'m.js':'','index.js':'','d/x.js':''},
  'app/node_modules/gpatself':{'package.json':json({name:'gpatself',exports:{'./*':'./*'}}),'index.js':'','a.js':''},
  // A folder mapping joins its target and what the subpath adds under the
  // package's root, as esbuild does: a ".." that leads the rest stops there,
  // so it names a file of the package or nothing, never the node_modules
  // directory's own files below; and the root itself is refused, before the
  // percent-decoding, so an encoded "." or ".." that reaches the package's
  // directory reads it as a directory (its main fields, then its index).
  'app/node_modules':{'a.js':'','b.js':'','x.js':'','index.js':''},
  'app/node_modules/hup':{'package.json':json({name:'hup',exports:{'./sub/':'./'}}),'a.js':'','index.js':''},
  'app/node_modules/hroot':{'package.json':json({name:'hroot',exports:{'./':'./'}}),'a.js':'','index.js':''},
  'app/node_modules/hdist':{'package.json':json({name:'hdist',exports:{'./sub/':'./dist/'}}),'a.js':'','dist/a.js':'','dist/x/y.js':''},
  'app/node_modules/harray':{'package.json':json({name:'harray',exports:{'./sub/':['./','./dist/']}}),'index.js':'','dist/index.js':'','dist/a.js':''},
  'app/node_modules/hmain':{'package.json':json({name:'hmain',main:'./m.js',exports:{'./sub/':'./dist/'}}),'m.js':'','index.js':'','dist/index.js':'','dist/x/y.js':''},
  // Where esbuild itself leaves the package (an encoded "..", a "\\" on
  // Windows, a pattern or a subpath without exports that starts with "..",
  // a target or a browser mapping with an encoded ".."), Elnor refuses.
  'app/node_modules/hpat':{'package.json':json({name:'hpat',exports:{'./*':'./*'}}),'a.js':''},
  'app/node_modules/hplain':{'package.json':json({name:'hplain'}),'a.js':''},
  'app/node_modules/htarget':{'package.json':json({name:'htarget',exports:{'.':'./%2e%2e/x.js','./x':'./%2e%2e/x.js','./in':'./lib/%2e%2e/a.js'}}),'a.js':''},
  'app/node_modules/hmainout':{'package.json':json({name:'hmainout',main:'../x.js'})},
  'app/node_modules/hbrowser':{'package.json':json({name:'hbrowser',main:'./index.js',browser:{'./index.js':'../x.js'}}),'index.js':''},
  'app/node_modules/fpatdot':{'package.json':json({name:'fpatdot',exports:{'./*':'./lib/*'}}),'lib/a.js':''},
  'app/node_modules/arrayexports':{'package.json':json({name:'arrayexports',exports:{'.':['./missing-but-valid.js','./index.js']}}),'index.js':''},
  'app/node_modules/@scope/kit':{'package.json':json({name:'@scope/kit',module:'./esm.mjs',main:'./cjs.cjs'}),'esm.mjs':'','cjs.cjs':''},
  'app/node_modules/badjson':{'package.json':'{"name": "badjson", main: }','index.js':''},
  'app/node_modules/trailingcomma':{'package.json':'{"name": "trailingcomma", "exports": "./index.js",}','index.js':''},
  'app/node_modules/commented':{'package.json':'// a package\n{"name": "commented", "main": "./main.js"}','main.js':'','index.js':''},
  'app/node_modules/nullexports':{'package.json':json({name:'nullexports',exports:null,main:'./index.js'}),'index.js':''},
  'app/node_modules/cssmain':{'package.json':json({name:'cssmain',main:'./style.css'}),'style.css':'p{}'},
  'app/node_modules/browsercond':{'package.json':json({name:'browsercond',exports:{'.':{node:'./node.js',browser:'./browser.js'}}}),'browser.js':''},
  'app/node_modules/importcond':{'package.json':json({name:'importcond',exports:{'.':{require:'./c.cjs',import:'./m.mjs'}}}),'m.mjs':''},
  'app/node_modules/importmissing':{'package.json':json({name:'importmissing',exports:{'.':{import:'./missing.mjs',default:'./index.js'}}}),'index.js':''},
  // A broken nearer copy without exports, over an outer one that works.
  'app/node_modules/outer':{'package.json':json({name:'outer',main:'./missing.js'})},
  'node_modules/outer':{'package.json':json({name:'outer',main:'./index.js'}),'index.js':''},
  'node_modules/onlyouter':{'package.json':json({name:'onlyouter'}),'index.js':''},
  // A nearer copy with exports that refuses the subpath: esbuild looks no further.
  'app/node_modules/exportsnear':{'package.json':json({name:'exportsnear',exports:{'./other':'./other.js'}}),'other.js':''},
  'node_modules/exportsnear':{'package.json':json({name:'exportsnear',main:'./index.js'}),'index.js':''},
  // A workspace package, linked into node_modules below.
  'packages/linked':{'package.json':json({name:'linked',main:'./index.js'}),'index.js':''},
  'packages/linkedtwin':{'package.json':json({name:'linkedtwin',main:'./lib/main.js'}),'lib/main.js':'','lib/main.ts':''},
};
const specifiers=[...new Set(Object.keys(layouts).map(at=>at.replace(/^(?:app\/)?node_modules\//,'').replace(/^@types\//,'')))]
  .filter(name=>!name.startsWith('packages/')&&name!=='app/node_modules').concat(['linked','linkedtwin','subfiles/sub','subfiles/sub.js','subfiles/dir','subfiles/data.json','subfiles/style.css','subfiles/missing','subfiles/withmani','subfiles/withmanimissing',
    'subfiles/missing.css','subfiles/logo.svg','subfiles/missing.svg','subfiles/dist/socket.io','subfiles/twin.js','subfiles/twin.jsx','subfiles/mtwin.mjs','subfiles/mtwin.js',
    'bmapsub/sub','bmapsub/sub.js','pattern/a','pattern/b','twinpattern/a',
    'folder/a.js','folder/a','folder/lib/b.js','folder/lib/b','folder/lib','folder/lib/c','folder/missing.js','folder/','foldersub/sub/x.js','foldersub/sub/x','foldersub/sub/t.js','foldersub/sub/missing',
    'foldermix/lib/x.js','foldertie/lib/x.js','foldertiereversed/lib/x.js','folderlong/lib/x.js','folderequal/lib/a/y.js','folderequalreversed/lib/a/y.js','foldermixlong/lib/x/y.js','folderbad/sub/a.js','foldercond/a.js','foldernull/a.js','foldernull/private/a.js',
    'fpat/./a','fpat/node_modules/x','fpat/../a','fpat/b/../a','fpat//a','fpat/%2e/a','fpat/b/c','fpat/x/NODE_MODULES/y','fpat/sp%20ace','fpat/a%2fb','fpat/%zz','fpat/','fpatarray/a',
    'fplain/./sub.js','fplain/node_modules/y.js','fplain//sub.js','fplain/d/../sub.js','fplain/../fplain/sub.js','fplain/%2e/sub.js',
    'froot/','froot','froot/a','farray/sub/a.js','farrayskip/sub/a.js','fnoslash/sub/','fnoslash/sub/a','fkey/sub/','fkey/sub','fexact/sub/a.js',
    'fsegments/sub/a.js','fsegments/sub/./a.js','fsegments/sub/../sub/a.js','fsegments/sub//a.js','fsegments/sub/b/c.js','fsegments/sub/%2e/a.js','fsegments/sub/b/../a.js','fsegments/sub/%2e%2e/x.js','fsegments/sub/node_modules/a.js',
    'fnested/sub/x/a.js','fnested/sub/x/','fdouble/sub/a.js','fup/sub/a.js','fcondnull/sub/a.js',
    'ftargets','ftargets/d','ftargets/e','ftargets/f','ftargets/g','ftargets/h','ftargets/i','ftargets/j','ftargets/l','ftargetcase','fpatdot/./a.js','fpatdot/a.js',
    'gdist/','gselfroot/sub/','gself/','gselfmain/sub/','gnoslashdir/sub/','gfileoverdir/sub/','gfile/sub/','gstar/','ginnerexports/sub/','ginnermain/sub/',
    'gup/sub/..','gup/sub/../','gup/sub/.','gup/sub/./','gplain/','gplain/.','gplain/d/..','gplain/d/../','gpatself/.',
    'hup/sub/../a.js','hup/sub/../b.js','hup/sub/../index.js','hup/sub/..','hup/sub/../','hup/sub/../hup/a.js','hup/sub/../../a.js','hup/sub/%2e%2e/b.js','hup/sub/..\\b.js',
    'hroot/../a.js','hroot/../b.js','hroot/..','hroot/../','hroot/../hroot/a.js','hroot/%2e','hroot/%2e/','hroot/%2e%2e/b.js',
    'hdist/sub/../a.js','hdist/sub/../dist/a.js','hdist/sub/../b.js','hdist/sub/..','hdist/sub/../dist/','hdist/sub/x/../a.js',
    'harray/sub/','harray/sub/..','harray/sub/a.js','hmain/sub/%2e%2e','hmain/sub/%2e%2e/','hmain/sub/x/%2e%2e/%2e%2e','hmain/sub/%2e%2e/index.js','hmain/sub/..',
    'hpat/../b.js','hpat/../a.js','hpat/../hpat/a.js','hplain/../b.js','hplain/..','hplain/../hplain/a.js','hdist/sub/%2e%2e/%2e%2e/x.js','htarget/x','htarget/in',
    'notinstalled','okpkg/missing']);
// A query or hash suffix ("pkg/a.js?x"), which esbuild strips, is no part of
// a package's path to Elnor: the classifier refuses it (ELN-MODULE-PATH)
// before the resolver is asked (tests/component-library.test.mjs).

// The specifiers esbuild resolves to a file outside the package's own
// directory, each of which Elnor refuses. A "\\" is a separator on Windows
// alone: elsewhere it is part of a file's name, and esbuild finds none.
const escapes=new Set(['hup/sub/%2e%2e/b.js','hroot/%2e%2e/b.js','hdist/sub/%2e%2e/%2e%2e/x.js','hpat/../b.js','hpat/../a.js','hplain/../b.js','hplain/..',
  'htarget','htarget/x','hmainout','hbrowser',...(process.platform==='win32'?['hup/sub/..\\b.js']:[])]);

function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-package-entry-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const [at,files] of Object.entries(layouts))for(const [name,text] of Object.entries(files)){
    const file=path.join(root,at,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);
  }
  fs.writeFileSync(path.join(root,'app','package.json'),json({name:'app',type:'module'}));
  for(const name of ['linked','linkedtwin'])fs.symlinkSync(path.join(root,'packages',name),path.join(root,'app','node_modules',name),process.platform==='win32'?'junction':'dir');
  return root;
}
// esbuild's answer, with the build's options: the file, 'disabled', or
// undefined where it cannot resolve.
async function esbuildResolves(root,specifier,mode){
  let answer;
  await esbuild.build({bundle:true,platform:'browser',format:'esm',conditions:[mode],mainFields:['browser','module','main'],write:false,logLevel:'silent',absWorkingDir:root,
    stdin:{contents:'import "elnor-probe";',resolveDir:root},plugins:[{name:'probe',setup(build){
      build.onResolve({filter:/^elnor-probe$/},async()=>{
        const result=await build.resolve(specifier,{resolveDir:path.join(root,'app'),kind:'import-statement'});
        answer=result.errors.length?undefined:result.path&&result.namespace==='file'?path.resolve(result.path):`disabled:${result.namespace}:${result.path}`;
        return {path:'probe',namespace:'elnor-empty'};
      });
      build.onLoad({filter:/.*/,namespace:'elnor-empty'},()=>({contents:''}));
    }}]});
  return answer;
}

test('Elnor resolves an ordinary package\'s entry as esbuild does, in both modes, and refuses what it cannot',async t=>{
  const root=fixture(t),from=path.join(root,'app','App.eln'),differences=[];
  for(const specifier of specifiers)for(const mode of ENTRY_MODES){
    const expected=await esbuildResolves(root,specifier,mode);
    const found=packageEntry(specifier,from,{host:ts.sys,mode});
    // By its real path, as esbuild and the classifier name it.
    const actual=found.file?fs.realpathSync.native(found.file):undefined;
    if(escapes.has(specifier)){
      // esbuild leaves the package here, and Elnor says so.
      const inside=expected&&!path.relative(fs.realpathSync.native(found.packageDir),expected).startsWith('..');
      if(!expected||inside||!/outside the package's directory$/.test(found.reason??''))differences.push(`${specifier} (${mode}): esbuild ${expected??'refuses'}, Elnor ${actual??'refuses: '+found.reason}; a refusal of a file outside the package was expected`);
      continue;
    }
    if(actual!==expected)differences.push(`${specifier} (${mode}): esbuild ${expected??'refuses'}, Elnor ${actual??'refuses: '+found.reason}`);
  }
  assert.deepEqual(differences,[]);
});

test('every refusal says why, and every path looked at is recorded',t=>{
  const root=fixture(t),from=path.join(root,'app','App.eln');
  const reason=(specifier,mode)=>packageEntry(specifier,from,{host:ts.sys,mode}).reason;
  assert.equal(reason('prodfirst','production'),'exports target ./missing.js does not exist');
  assert.equal(reason('prodfirst','development'),undefined);
  assert.equal(reason('bmap','production'),'its "browser" field maps ./index.js to ./missing.js, which does not exist');
  assert.equal(reason('ghost','production'),'ghost is not installed');
  assert.match(reason('typesexports','development'),/no target for the conditions browser, import, default and development/);
  // A path that leaves the package is refused, with where it leads.
  assert.equal(reason('hplain/../b.js','production'),'it names ../b.js, outside the package\'s directory');
  assert.equal(reason('htarget','development'),'it names ../x.js, outside the package\'s directory');
  assert.equal(reason('hplain/../hplain/a.js','production'),undefined);
  // A folder mapping never leaves its package: a leading ".." stops at the
  // package's root, which is itself refused.
  const file=specifier=>packageEntry(specifier,from,{host:ts.sys,mode:'production'}).file;
  assert.equal(path.resolve(file('hup/sub/../a.js')),path.join(root,'app','node_modules','hup','a.js'));
  assert.equal(reason('hup/sub/../b.js','production'),'exports target ./b.js names no file');
  for(const specifier of ['hup/sub/..','hup/sub/../','hup/sub/','hroot/..','hroot/'])
    assert.equal(reason(specifier,'production'),'exports target ./ names the package\'s own directory',specifier);
  const inputs=new Set();
  packageEntry('mainmissingindex',from,{host:ts.sys,mode:'production',inputs});
  for(const file of ['app/node_modules/mainmissingindex/package.json','app/node_modules/mainmissingindex/missing.js','app/node_modules/mainmissingindex/missing.ts','app/node_modules/mainmissingindex/index.js'])
    assert.ok(inputs.has(path.join(root,...file.split('/'))),[...inputs].join('\n'));
});

// A link inside a package that leads out of it: the path as written reads as
// the package's own, so the refusal names the link and where it leads.
test('a path that leaves its package through a link names the link and where it leads',t=>{
  const root=fixture(t),from=path.join(root,'app','App.eln'),packageDir=path.join(root,'app','node_modules','hlink');
  fs.mkdirSync(path.join(root,'shared','deep'),{recursive:true});
  fs.writeFileSync(path.join(root,'shared','x.js'),'export const x = 1;\n');
  fs.writeFileSync(path.join(root,'shared','deep','y.js'),'export const y = 1;\n');
  fs.mkdirSync(packageDir,{recursive:true});
  fs.writeFileSync(path.join(packageDir,'package.json'),json({name:'hlink',version:'1.0.0',type:'module',exports:{'.':'./lib/x.js','./y':'./lib/deep/y.js'}}));
  const link=path.join(packageDir,'lib');
  fs.symlinkSync(path.join(root,'shared'),link,process.platform==='win32'?'junction':'dir');
  // Removed as a link, before the fixture's directory is.
  try{
    const reason=specifier=>packageEntry(specifier,from,{host:ts.sys,mode:'production'}).reason,leads=path.join(root,'shared');
    assert.equal(reason('hlink'),`it names lib/x.js, where lib is a link to ${leads}, outside the package's directory`);
    assert.equal(reason('hlink/y'),`it names lib/deep/y.js, where lib is a link to ${leads}, outside the package's directory`);
  }finally{removeLink(link);}
});
