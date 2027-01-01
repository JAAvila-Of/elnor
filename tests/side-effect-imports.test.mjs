import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseSurface} from '../src/parser.mjs';
import {formatSurface,applyFormatEdits} from '../src/formatter.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {packageProject} from './package-fixtures.mjs';

const component='component A() {\n  ui {\n    p "ok"\n  }\n}\n';

test('a Surface header accepts import "x" before the component',()=>{
  const ir=parseSurface('import "./a.css";\nimport {x} from "./m.ts";\n'+component,'A.eln');
  assert.equal(ir.imports[0].path,'./a.css');
  assert.equal(ir.imports[0].binding,'none');
  assert.equal(ir.imports[0].local,undefined);
  assert.equal(ir.imports[1].binding,'named');
});

test('binding kinds are recorded',()=>{
  const ir=parseSurface('import a from "./a.ts";\nimport * as ns from "./b.ts";\nimport {c} from "./c.ts";\nimport d, {e} from "./d.ts";\n'+component,'A.eln');
  assert.deepEqual(ir.imports.map(imp=>imp.binding),['default','namespace','named','named']);
});

test('a side-effect import of a local module survives emission',async t=>{
  const p=packageProject(t,'elnor-side-effect-');
  p.write('app/setup.ts','(globalThis as {elnorSideEffect?: number}).elnorSideEffect = 1;\nexport {};\n');
  const entry=p.write('app/Side.eln','import "./setup.ts";\n'+component.replace('A()','Side()'));
  const built=buildSurfaceProject(entry,{outputDir:p.outputDir,checkOutputDir:p.checkOutputDir});
  delete globalThis.elnorSideEffect;
  await import(pathToFileURL(path.join(built.output,...built.entryOutput.split('/'))).href);
  assert.equal(globalThis.elnorSideEffect,1);
});

test('the formatter keeps side-effect imports',()=>{
  const source='import "./a.css";\n'+component;
  const result=formatSurface(source,{filename:'A.eln'});
  assert.deepEqual(result.diagnostics,[]);
  assert.equal(applyFormatEdits(source,result.edits),source);
});
