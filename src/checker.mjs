// Convert Surface declarations and UI use sites into ordinary TypeScript.
// This reuses the TS checker for props, events, expressions, and cross-file imports.
import path from 'node:path';
import { getTs, surfaceDiagnosticMessage } from './typescript.mjs';
import {resolveModule,resolutionMode} from './module-resolution.mjs';
import {createTypeScriptOptions,assetResolution} from './typescript-configuration.mjs';
import {componentContract} from './component-contract.mjs';
import { validateGraph } from './semantic-validation.mjs';
import {untypedTagHandler,resolveComponentImports,withComponentImports,componentUseDiagnostics,componentSymbol,javascriptLinkingDiagnostics,pathCaseSites,miscasedModuleDiagnostic,declarationsAt,heldModule,reachedFiles,refusedImport,stylesheetBinding,assetModuleError,lineSite} from './component-imports.mjs';
import {sourceKey,surfaceRecords,sourcePath,sourceImport,logicalKey,projectionName,facadeName,facadeText,surfaceResolution,fileOnDisk,programKey,referencedPaths,caseRoots,addReferenceNames,packageFile} from './source-identity.mjs';
import {classifySpecifier,libraryOf,libraryEscape,escapableSpecifier,shareSurfaceWalks,surfaceWalksOf} from './component-library.mjs';
import {observeFileHost} from './observed-host.mjs';
import {classifyImport,createModulePlanner,libraryCode,libraryError,libraryRefusals,literalRefusal} from './module-plan.mjs';
import {validateComponent} from './component-validation.mjs';
import {refusedModules} from './import-validation.mjs';
import {actionFunctionPrefix, guardCallChecks, guardCallConflicts, guardedBodyOffset} from './action-guards.mjs';
import {projectReactiveState} from './language-projection.mjs';
import {actionGroupType, durableActionType, managedActionMessage, managedActionNames, managedActionType, memberGroupType} from './action-groups.mjs';
import {durableHelperNames, durableHelpers, durableMemberTypes, durableTypeErrors, memberBodyPieces} from './durable-checks.mjs';
const ts=getTs();
const normalize=s=>s.replaceAll('\\','/');
export function virtualCheckSource(ir){
  const lines=[],map=[],actionMappings=[],guardChecks=[];let generatedOffset=0;
  const add=(s,line,step=0)=>{for(const x of String(s).split('\n')){lines.push(x);map.push(line);generatedOffset+=x.length+1;line+=step;}};
  // Exact source ranges of owners and actions, for durable errors. Other
  // positions are reported by line.
  // handlerParams: where the parameters of each event handler of a
  // component tag are in the generated text (untypedTagHandler).
  const segments=[],generatedTypeRanges=[],handlerParams=[];
  const durable={members:[],owners:[],skipped:[],toOriginal(start,length){
    const segment=segments.find(s=>start>=s.generatedStart&&start+length<=s.generatedStart+s.length);
    return segment?{start:segment.originalStart+start-segment.generatedStart,length}:null;
  }};
  const durableNames=durableHelperNames(ir);
  // The header is the Surface file's own text, its paths as written, and keeps
  // its lines: an error in its third import is on that line.
  if(ir.header)add(ir.header,ir.source.slice(0,ir.headerSpan.start).split('\n').length,1);
  if(durableNames)add(durableHelpers(durableNames),1);
  add(`function __validateComponent(${ir.params.map(p=>p.raw).join(', ')}) {`,1);
  // At runtime groups and their members exist before states and calcs, which
  // may read them. The owners read bindings and are checked after the calcs.
  for(const group of ir.actionGroups)add(`const ${group.name} = {} as ${actionGroupType};`,group.line);
  const managed=managedActionNames(ir);
  const actionPieces=ir.actions.map(authored=>memberBodyPieces(authored,ir.source,durableNames));
  for(const [index,authored] of ir.actions.entries()){
    const implementation=managed.get(authored.name);
    if(!implementation)continue;
    const member=actionPieces[index].some(piece=>piece.durableCall);
    const head=`const ${authored.name} = {} as `;
    const type=member?durableActionType(implementation,durableMemberTypes(durableNames,authored)):managedActionType(implementation);
    if(member)generatedTypeRanges.push({start:generatedOffset+head.length,end:generatedOffset+head.length+type.length});
    add(head+type+';',authored.line);
  }
  for(const state of ir.states)add(`let ${state.name}${state.type} = (${state.expr});`,state.line,1);
  let reactiveState='';
  projectReactiveState(ir.states,text=>{reactiveState+=text;},state=>{reactiveState+=state.name;});
  if(reactiveState)add(reactiveState.trimEnd(),1);
  for(const calc of ir.calcs)add(`const ${calc.name} = (${calc.expr});`,calc.line,1);
  for(const group of ir.actionGroups){
    let text='void [';
    group.owners.forEach((owner,index)=>{
      if(index)text+=', ';
      if(group.policy==='durable'){
        const offset=generatedOffset+text.length;
        durable.owners.push({offset,length:owner.expr.length,span:owner.exprSpan,expr:owner.expr});
        segments.push({generatedStart:offset,originalStart:owner.exprSpan.start,length:owner.expr.length});
      }
      text+=owner.expr;
    });
    add(text+'];',group.line);
  }
  if(ir.events.length){
    add(`const emit: {${ir.events.map(e=>`${e.name}: (${e.params.map(p=>`${p.name}: ${p.type}`).join(', ')}) => void`).join(';')}} = {${ir.events.map(e=>`${e.name}: (${e.params.map(p=>p.name).join(', ')}) => {}`).join(',')}};`,ir.events[0].line);
  } else add('const emit = {};',1);
  for(const [index,authored] of ir.actions.entries()){
    const implementation=managed.get(authored.name);
    const pieces=actionPieces[index],member=pieces.some(piece=>piece.durableCall);
    let action=authored;
    if(implementation){
      action={...authored,name:implementation};
      action.functionSource=actionFunctionPrefix(action)+authored.functionSource.slice(actionFunctionPrefix(authored).length);
    }
    // A durable member wraps its first call, so its body is rebuilt from the pieces.
    if(member)action={...action,functionSource:actionFunctionPrefix(action)+pieces.map(({span,text})=>span?ir.source.slice(span.start,span.start+span.length):text).join('')+'}'};
    // A member sees its own group with the signal of its invocation.
    const shadowed=implementation&&ir.actionGroups.some(group=>group.name===authored.group);
    const prefix=shadowed?`const ${implementation} = (() => { const ${authored.group} = {} as ${memberGroupType}; return `:'';
    const start=generatedOffset+prefix.length,bodyStart=start+actionFunctionPrefix(action).length;
    if(action.bodySegments)guardChecks.push(...guardCallChecks({bodySegments:pieces},bodyStart));
    segments.push({generatedStart:bodyStart-') {'.length-action.paramsSpan.length,originalStart:action.paramsSpan.start,length:action.paramsSpan.length});
    let offset=bodyStart,callOffset=-1;
    for(const {span,text,durableCall} of pieces){
      if(span)segments.push({generatedStart:offset,originalStart:span.start,length:span.length});
      offset+=span?span.length:text.length;
      if(durableCall)callOffset=offset;
    }
    if(member)durable.members.push({group:authored.group,callee:authored.durable.callee,root:authored.durable.callee.split('.')[0].trim(),functionOffset:start,callOffset});
    // A member whose shape is invalid already has a Surface error; its calls
    // are not reported again.
    else if(authored.durable!==undefined)durable.skipped.push({start,end:start+action.functionSource.length});
    add(prefix+action.functionSource+(shadowed?'; })();':''),action.line);
    actionMappings.push({start,end:start+action.functionSource.length,action,...(member?{pieces}:{})});
  }
  if(ir.disposal)add(`(() => { ((__elnor_result: void) => {})(${ir.disposal.expr}); });`,ir.disposal.line);
  add('function __checkUI(){',1);
  function emitNodes(nodes){
    for(const node of nodes){
      for(const key of ['ariaPressed','ariaCurrent'])if(node[key+'Expr']!==undefined)add(`((__elnor_aria: boolean) => {})((${node[key+'Expr']}));`,node.line);
      if(node.disabledExpr!==undefined)add(`((__elnor_disabled: boolean) => {})((${node.disabledExpr}));`,node.line);
      if(node.hrefExpr!==undefined)add('((to: {readonly href: string & {readonly __elnorLocalPath: true}}) => {})((' + node.hrefExpr + '));',node.line);
      if(node.classExpr!==undefined)add(`((__elnor_class: string) => {})((${node.classExpr}));`,node.line);
      if(node.errorExpr!==undefined)add(`((__elnor_error: string) => {})((${node.errorExpr}));`,node.line);
      if(node.focusInvalidExpr!==undefined)add(`((__elnor_focus_invalid: boolean) => {})((${node.focusInvalidExpr}));`,node.line);
      if(node.onInputExpr!==undefined)add(`((__elnor_on_input: (value: string) => void) => {})((${node.onInputExpr}));`,node.line);
      if(node.kind==='container'||node.kind==='fill'){if(node.submitExpr!==undefined)add(`void (${node.submitExpr});`,node.line);if(node.resetExpr!==undefined)add(`void (${node.resetExpr});`,node.resetLine);emitNodes(node.children);continue;}
      if(node.kind==='slot'){continue;}
      if(node.kind==='if'){add(`if (${node.expr}) {`,node.line);emitNodes(node.children);add('}',node.line);continue;}
      if(node.kind==='each'){add(`for (const ${node.variable} of (${node.collection})) { void (${node.key});`,node.line);emitNodes(node.children);add('}',node.line);continue;}
      if(node.kind==='text'){add(`void (${node.expr});`,node.line);continue;}
      if(node.kind==='input'){add(node.tag==='select'?`${node.binding} = ((__elnor_select: string): (${node.options.map(o=>JSON.stringify(o.value)).join('|')||'never'}) => __elnor_select as (${node.options.map(o=>JSON.stringify(o.value)).join('|')||'never'}))(${node.binding});`:node.tag==='checkbox'?`${node.binding} = ((__elnor_checked: boolean): boolean => __elnor_checked)(${node.binding});`:node.tag==='textarea'?`${node.binding} = ((__elnor_text: string): string => __elnor_text)(${node.binding});`:`void (${node.binding});`,node.line);continue;}
      if(node.kind==='button'){add(`void (${node.label}); void (${node.expr});`,node.line);continue;}
      if(node.kind==='on'){add(`void (${node.expr});`,node.line);continue;}
      if(node.kind==='component'){
        const props=`{${node.props.map(p=>`${p.name}: (${p.expr})`).join(',')}}`;
        const listeners=node.children.filter(n=>n.kind==='on');
        const fills=node.children.filter(n=>n.kind==='fill');
        const content=node.children.filter(n=>n.kind!=='fill'&&n.kind!=='on');
        // Each handler on a line of its own, mapped to the line it is
        // written on: an error in it is reported there, as the editor
        // reports it, not at the tag above it.
        add(`${node.name}(${props}, {`,node.line);
        for(const listener of listeners){
          const start=generatedOffset+`${listener.name}: (`.length;
          handlerParams.push({start,end:start+(listener.param??'').length});
          add(`${listener.name}: (${listener.param??''}) => (${listener.expr}),`,listener.line);
        }
        add('}, {',node.line);
        if(content.length){add('default: () => {',node.line);emitNodes(content);add('},',node.line);}
        for(const fill of fills){add(`${fill.name}: () => {`,fill.line);emitNodes(fill.children);add('},',fill.line);}
        add('});',node.line);
      }
    }
  }
  emitNodes(ir.ui);
  add('}',1);
  add('}',1);
  add(componentContract(ir),1);
  return {source:lines.join('\n')+'\n',lineMap:map,actionMappings,guardChecks,durable,generatedTypeRanges,handlerParams,managed};
}
function actionDiagnosticLine(entry,offset){
  if(!entry||typeof offset!=='number')return undefined;
  const mapped=entry.actionMappings.find(part=>offset>=part.start&&offset<part.end);
  if(!mapped)return undefined;
  const {action}=mapped,{paramsSpan,bodySpan,nameSpan}=action;
  if(!paramsSpan||!bodySpan||!nameSpan||typeof entry.ir.source!=='string')return undefined;
  const prefix=`${action.async?'async ':''}function ${action.name}(`;
  const relative=offset-mapped.start,paramsEnd=prefix.length+action.params.length,bodyStart=paramsEnd+') {'.length;
  let original;
  if(relative<prefix.length)original=nameSpan.start;
  else if(relative<paramsEnd)original=paramsSpan.start+relative-prefix.length;
  else if(relative<bodyStart)original=bodySpan.start-1;
  else if(mapped.pieces)original=guardedBodyOffset(mapped.pieces,relative-bodyStart)??bodySpan.start;
  else if(action.bodySegments)original=guardedBodyOffset(action.bodySegments,relative-bodyStart)??action.nameSpan.start;
  else if(relative<bodyStart+bodySpan.length)original=bodySpan.start+relative-bodyStart;
  else original=bodySpan.start+bodySpan.length;
  return entry.ir.source.slice(0,original).split('\n').length;
}
// Type checks a graph of Surface records and writes nothing. extraFiles:
// declaration files added to the program (elnor.json types); root: the
// directory the project was given by (facadeName); libraries: the run's
// library cache (component-library.mjs), which reading the graph filled with
// the libraries it reached. A library's files are checked as the
// application's own; a package's are not (packageFile).
export function typecheckGraph(graph,{modules,extraFiles=[],root,onDependency,onProgram,onComponents,libraries=new Map()}={}){
  let records;
  try{records=surfaceRecords(graph);}catch(error){if(error.diagnostics)return error.diagnostics;throw error;}
  const moduleHost=onDependency?observeFileHost({...modules??ts.sys},onDependency):modules;
  const sources=records.map(ir=>({ir,v:virtualCheckSource(ir)}));
  // A projection never has a name a triple-slash reference in the program
  // names (referencedPaths), and a file a reference names by a path in
  // another case is a root by the name the disk spells first (caseRoots):
  // the program is built again, with such names taken and such roots added,
  // until it needs none. A local module a reference names is held by the
  // reference's name, which an import of it then takes too (moduleFileName),
  // where that is not the name the import gets anyway (addReferenceNames):
  // names are only added, the first one staying. None of this changes what a
  // reference or an import reaches, so a few builds at most settle it, and a
  // project that needs none of it is built once.
  // A module packaging refuses by its path through a value import has that
  // error where it is named, and a tag that resolves through it is not told
  // again that it names no component. The module's own errors are its own:
  // discovery reads it as any other, so nothing in it follows from the
  // refusal. A refused library import refuses only itself: it resolves to no
  // module, and changes nothing of what a file is. One planner, with the
  // run's library cache, plans every import of the check.
  const planner=createModulePlanner(moduleHost,{libraries});
  const refused=refusedModules(records,{include:planner.include,libraries});
  // Whether a file is an ordinary package's (packageFile: under
  // node_modules, and no library's source), whose .eln paths stay
  // unresolved; asked once a file.
  const ownership=new Map();
  const packageModule=file=>{
    if(!ownership.has(file))ownership.set(file,packageFile(file,libraries));
    return ownership.get(file);
  };
  // A library's error is reported, and its import refused, at every import
  // the planner keeps in any module the program checks, whether a Surface
  // file reaches the module through a value or only through types: a
  // library's validity does not depend on how its importer is reached. Each
  // module is planned once, where it writes a library import that is not
  // valid (or, in a library's module, any relative path); its refusals join
  // the check's (refused), by name (libraryRefusals).
  const moduleRefusals=new Map();
  function refusalsOf(file){
    const key=sourceKey(file);
    if(!moduleRefusals.has(key)){
      const found=packageModule(file)?new Map():libraryRefusals(planner.errors(sourcePath(file)),file);
      for(const errors of found.values())for(const error of errors)refused.add(`${sourceKey(error.file)}#${error.start}`);
      moduleRefusals.set(key,found);
    }
    return moduleRefusals.get(key);
  }
  // Whether a literal of a program's source file resolves to no module: in a
  // Surface file's header, a path a library's error is reported at; in a
  // module, a name the module refuses (one answer for every import of a
  // name in one resolution mode, whatever their order). A Surface file's
  // module is not the Surface file: its one literal, at a place of its own
  // (facadeText), is never a specifier of the Surface file.
  const opts=createTypeScriptOptions();
  // The probe cache walks a package for Surface files once a run, with the
  // run's cache (shareSurfaceWalks).
  const headerNames=new WeakMap(),probing=shareSurfaceWalks(new Map(),surfaceWalksOf(libraries));
  // A file's real path, looked up once: every literal of a file asks it.
  const reals=new Map();
  const realOf=file=>{if(!reals.has(file))reals.set(file,sourcePath(file));return reals.get(file);};
  const refusedLiteral=(literal,containingFile,sourceFile,{projectionOf,facadeOf})=>{
    if(!sourceFile||facadeOf(containingFile))return false;
    const entry=projectionOf(containingFile);
    // A library's source stays inside its package: a reference any of its
    // files makes that resolves outside it (libraryEscape, the one test)
    // resolves to no module, wherever it is written (a Surface file's
    // header or body, a module, a declaration file) and whatever its form
    // (a declaration the build plans or one only types read, an import
    // type expression, a typeof of one), and is told where it is, once.
    const escape=libraries.size&&escapableSpecifier(literal.text)?libraryEscape(literal.text,realOf(entry?entry.ir.filename:containingFile),{cache:libraries}):undefined;
    if(escape){noteSurface(literal,containingFile,sourceFile,escape,entry);return true;}
    if(entry){
      // A name nothing provides (absent) resolves to no module either way:
      // its refusal holds no literal, so an import of it the planner does
      // not refuse keeps TypeScript's TS2307.
      if(!headerNames.has(entry.ir))headerNames.set(entry.ir,new Set(entry.ir.imports.filter(imp=>refusedImport(refused,entry.ir.filename,imp.pathSpan.start)
        &&!classifySpecifier(imp.path,sourcePath(entry.ir.filename),{ts,cache:probing})?.absent).map(imp=>imp.path)));
      return headerNames.get(entry.ir).has(literal.text);
    }
    // Not a package's file, which the application does not compile.
    if(packageModule(containingFile))return false;
    // Whether the name may be refused at all asks the classifier with a cache
    // of its own: what it finds here records no library of the run.
    const name=literal.text,relative=/^\.\.?\//.test(name);
    const found=relative?undefined:classifyImport(name,sourcePath(containingFile),{ts,cache:probing});
    // What refuses it is one rule for every tool (literalRefusal). An
    // ordinary package that leads to a Surface file, or a self-name whose
    // exports give the subpath no target, is refused at every import of its
    // name: the package cannot be typed as Elnor would compile it.
    const refusal=literalRefusal(name,found,{declaration:sourceFile.isDeclarationFile,commonjs:()=>ts.getModeForUsageLocation(sourceFile,literal,opts)===ts.ModuleKind.CommonJS,
      inLibrary:()=>!!libraryOf(sourcePath(containingFile),{cache:libraries}),refusals:()=>refusalsOf(containingFile)});
    if(refusal?.every)noteSurface(literal,containingFile,sourceFile,found);
    // A name nothing provides (absent) is reported where the planner refuses
    // it, and holds no literal: each import of it resolves to no module as
    // TypeScript resolves it, and one the planner does not refuse keeps
    // TS2307, whatever else the module imports.
    return !!refusal&&(refusal.every||!found?.absent);
  };
  // ELN-PACKAGE-SURFACE at each import of a module that names such a
  // package, by where its specifier's text starts, as the planner reports a
  // library's error at a value import; and a library's escape at every
  // reference that makes it. One a Surface file writes (entry: its
  // projection) is placed in the Surface file, on the line the projection
  // maps it to, where the line has its text (lineSite), as every tool
  // places it.
  const surfaceErrors=new Map();
  function noteSurface(literal,containingFile,sourceFile,found,entry){
    const at=literal.getStart(sourceFile)+1;
    const line=entry?actionDiagnosticLine(entry,at)??entry.lineMap[sourceFile.getLineAndCharacterOfPosition(at).line]:sourceFile.getLineAndCharacterOfPosition(at).line+1;
    const file=entry?entry.ir.filename:normalize(path.resolve(sourcePath(containingFile)));
    const {start,length}=entry?lineSite(entry.ir.source,line,literal.text):{start:at,length:literal.text.length};
    const key=`${sourceKey(file)}#${start}`;
    if(surfaceErrors.has(key))return;
    refused.add(key);
    surfaceErrors.set(key,{code:found.code,message:found.message,file,line,start,length,...(libraryCode(found.code)?{}:{refusal:true})});
  }
  // The files of a program valid imports reach: a library's file TypeScript
  // loads only through a refused import is never compiled, so it is not
  // checked, and the references it writes add no root.
  const reachedIn=built=>reachedFiles(ts,built.program,{refusedAt:(source,literal)=>refusedLiteral(literal,source.fileName,source,built)});
  const referenced=new Set(),cased=new Set(),references=new Map();
  let built,reached;
  for(;;){
    built=buildProgram(sources,{modules,extraFiles,root,onDependency,onProgram,references,libraries,packageModule,refusedLiteral,roots:[...cased].sort(),taken:name=>fileOnDisk(name)||referenced.has(programKey(ts,name))});
    const names=new Set(built.files.map(file=>programKey(ts,file)));
    const clashes=[...referencedPaths(ts,built.program)].filter(key=>names.has(key));
    reached=reachedIn(built);
    const roots=[...caseRoots(ts,built.program,libraries,reached)].filter(file=>!cased.has(file));
    const named=addReferenceNames(ts,built.program,references,root,libraries,reached);
    if(!clashes.length&&!roots.length&&!named)break;
    for(const key of clashes)referenced.add(key);
    for(const file of roots)cased.add(file);
  }
  const {program,host,files,projectionOf,facadeOf,virtuals,reads,resolutions,held}=built;
  // TypeScript decides which imported names are components; validation then
  // sees them as component records, like default .eln imports.
  const virtualOf=file=>projectionOf(file)?.ir.filename;
  const {components,diagnostics:importErrors}=resolveComponentImports(ts,program,records,{virtualOf,refused,libraries,reached});
  const errors=[];
  // A library's error in a module that several Surface files reach is
  // reported once, where its specifier is.
  const placed=new Set();
  const validate=ir=>validateComponent(ir,{moduleHost,include:planner.include,libraries});
  for(const error of validateGraph(withComponentImports(new Map(records.map(ir=>[path.resolve(ir.filename),ir])),components),{moduleHost,libraries,validate})){
    if(libraryError(error)){const key=`${error.code}:${sourceKey(error.file)}:${error.start}`;if(placed.has(key))continue;placed.add(key);}
    errors.push(error);
  }
  // And in a module no Surface file reaches through a value, and at an
  // import only types read of an ordinary package that leads to a Surface
  // file (surfaceErrors).
  for(const found of [...moduleRefusals.values(),new Map([['',[...surfaceErrors.values()]]])])for(const list of found.values())for(const {code,message,file,line,start,length,refusal} of list){
    const key=`${code}:${sourceKey(file)}:${start}`;
    if(placed.has(key))continue;
    placed.add(key);
    errors.push({code,message,file,line,start,length,...(refusal?{refusal}:{})});
  }
  errors.push(...importErrors);
  // What TypeScript reports in the import or export declaration a library's
  // error is reported at follows from it (a module it cannot find, or a
  // JavaScript file it does not type): only the library's error is told.
  const followers=libraryFollowers(program,errors,{records,projectionFile:ir=>files.find(file=>projectionOf(file).ir===ir),held});
  const isComponent=componentSymbol(ts,program.getTypeChecker(),{virtualOf});
  const locals=program.getSourceFiles().filter(source=>virtualOf(source.fileName)===undefined&&!facadeOf(source.fileName)&&!source.isDeclarationFile&&!packageFile(source.fileName,libraries,reached));
  for(const source of locals)errors.push(...componentUseDiagnostics(ts,program,source,isComponent,{libraries}));
  for(const d of javascriptLinkingDiagnostics(ts,program,locals.filter(source=>/\.[cm]?jsx?$/i.test(source.fileName)),host)){
    errors.push({code:`TS${d.code}`,file:normalize(path.resolve(d.file.fileName)),line:d.file.getLineAndCharacterOfPosition(d.start).line+1,message:ts.flattenDiagnosticMessageText(d.messageText,' ')});
  }
  onComponents?.(components);
  // A relative module path in another case than the disk's, where it is
  // written: in a module, or in a Surface header, whose text a projection
  // holds from its start.
  for(const source of program.getSourceFiles()){
    if(program.isSourceFileDefaultLibrary(source)||packageFile(source.fileName,libraries,reached)||facadeOf(source.fileName))continue;
    const entry=projectionOf(source.fileName);
    // A triple-slash reference by which a library's file names a file
    // outside its package is refused as any other reference (libraryEscape).
    // TypeScript loads a referenced file with no question to its host, so
    // what the file declares stays declared, here as in an editor.
    if(!entry)for(const reference of source.referencedFiles){
      const escape=libraryEscape(reference.fileName,sourcePath(source.fileName),{cache:libraries,reference:true});
      if(escape)errors.push({code:escape.code,message:escape.message,file:normalize(path.resolve(sourcePath(source.fileName))),line:source.getLineAndCharacterOfPosition(reference.pos).line+1,start:reference.pos,length:reference.end-reference.pos});
    }
    for(const {stored,...site} of pathCaseSites(ts,program,source)){
      if(!entry){errors.push(miscasedModuleDiagnostic({...site,importer:normalize(path.resolve(source.fileName))},stored));continue;}
      const start=entry.ir.headerSpan.start+site.start;
      errors.push(miscasedModuleDiagnostic({...site,importer:entry.ir.filename,start,line:entry.ir.source.slice(0,start).split('\n').length},stored));
    }
  }
  for(const file of files){
    const {ir,guardChecks,durable,lineMap}=projectionOf(file);
    for(const error of guardCallConflicts(ts,program,file,guardChecks)){
      errors.push({...error,file:ir.filename,line:ir.source.slice(0,error.start).split('\n').length});
    }
    for(const {generated,...error} of durableTypeErrors(ts,program,file,{durable})){
      const line=generated===undefined?ir.source.slice(0,error.start).split('\n').length
        :lineMap[program.getSourceFile(file).getLineAndCharacterOfPosition(generated).line];
      errors.push({...error,file:ir.filename,line});
    }
  }
  const assetErrors=new Set();
  for(const d of ts.getPreEmitDiagnostics(program)){
    const file=d.file&&normalize(path.resolve(d.file.fileName));
    // A Surface file's module is Elnor's text, not the user's: the plugin
    // shows nothing in it either.
    if(facadeOf(file))continue;
    // The planner tells a stylesheet import that binds names.
    if(d.file&&stylesheetBinding(ts,d.file,d.start))continue;
    // The files of a package whose library import is refused, and the
    // declarations a library's error is reported at (libraryFollowers).
    // A package's file (packageFile: under node_modules, no library's
    // source) is not the application's: nothing in it is reported.
    if(file&&(packageFile(file,libraries,reached)||followers.get(sourceKey(file))?.some(range=>d.start>=range.start&&d.start<range.end)))continue;
    const entry=projectionOf(file);
    // A durable member type repeats an error of the mapped call.
    if(entry?.generatedTypeRanges.some(range=>d.start>=range.start&&d.start<range.end))continue;
    // So does an untyped handler parameter of a tag whose name has no type.
    if(entry&&untypedTagHandler(ts,program.getTypeChecker(),d.file,d,entry.handlerParams))continue;
    const position=d.file?.getLineAndCharacterOfPosition(d.start??0);
    const line=actionDiagnosticLine(entry,d.start)??entry?.lineMap[position?.line??0]??((position?.line??0)+1);
    // What names the module Elnor types a stylesheet or an asset with is
    // ELN-ASSET-IMPORT there, once: in a module where TypeScript reports
    // it, in a Surface file where its line has the text reported (lineSite).
    const asset=d.file&&assetModuleError(ts,d.file,d);
    if(asset){
      const site=entry?lineSite(entry.ir.source,line,d.file.text.slice(d.start,d.start+d.length)):{start:d.start,length:d.length};
      const told=JSON.stringify([file,site.start,site.length,asset.message]);
      if(!assetErrors.has(told)){assetErrors.add(told);errors.push({...asset,file:entry?.ir.filename??file,line,...site});}
      continue;
    }
    // A message names a managed action, not its generated implementation.
    const message = entry ? managedActionMessage(surfaceDiagnosticMessage(ts, d, () => program.getTypeChecker()), entry.managed) : ts.flattenDiagnosticMessageText(d.messageText, ' ');
    errors.push({code:`TS${d.code}`,file:entry?.ir.filename??file??'unknown',line,message});
  }
  onProgram?.({program,reads,resolutions,entryFiles:virtuals});
  // The mark a refusal carries (libraryError) is the tools' own.
  return errors.map(({refusal,...error})=>error);
}
// The import and export declarations of a program at whose specifier a
// library's error is reported (libraryError), in a Surface file's header or in
// a module, by the source key of the file TypeScript reports in. A
// projection starts with its Surface file's header, so its offsets are the
// header's (projectionFile gives a record's projection).
// So are those of every literal a refusal leaves unresolved (held: by the
// source key of its file, where each literal's text starts), and the literal
// itself, where TypeScript says it cannot find the module.
function libraryFollowers(program,errors,{records,projectionFile,held=new Map()}){
  const starts=new Map([...held].map(([key,set])=>[key,new Set(set)]));
  for(const error of errors){
    if(!libraryError(error)||typeof error.start!=='number')continue;
    const ir=records.find(record=>sourceKey(record.filename)===sourceKey(error.file));
    const file=ir?projectionFile(ir):error.file;
    if(file===undefined)continue;
    const key=sourceKey(file);
    if(!starts.has(key))starts.set(key,new Set());
    starts.get(key).add(ir?error.start-ir.headerSpan.start:error.start);
  }
  const found=new Map();
  if(!starts.size)return found;
  for(const source of program.getSourceFiles()){
    const key=sourceKey(source.fileName);
    if(!starts.has(key))continue;
    const literals=(source.imports??[]).filter(literal=>held.get(key)?.has(literal.getStart(source)+1)).map(literal=>({start:literal.getStart(source),end:literal.end}));
    found.set(key,[...declarationsAt(ts,source,starts.get(key)),...literals]);
  }
  return found;
}
// The program of a graph's projections. taken(name): whether a name is not
// free for a projection (projectionName); roots: the files it holds first;
// references: the names triple-slash references hold local modules by
// (addReferenceNames); libraries: the run's library cache;
// refusedLiteral(literal, containingFile, sourceFile, program parts): whether
// a literal resolves to no module, a library's import the check refuses.
// held: where each refused literal's text starts, by its file's source key.
// packageModule(file): whether a file is an ordinary package's (packageFile).
function buildProgram(sources,{modules,extraFiles,root,onDependency,onProgram,references,libraries,packageModule,refusedLiteral,roots,taken}){
  // Each projection is a source file served from memory at its name
  // (projectionName), the name the editor gives it, and is a root. Whatever
  // names a Surface file by its .eln path reaches its module (facadeName), at
  // the Surface file's own path as Elnor's plugin has it, which re-exports the
  // projection's component (resolve). Every other question about a file, and
  // every read, goes to the disk.
  const files=[],projections=new Map(),byName=new Map(),byFacade=new Map();
  for(const {ir,v} of sources){
    const file=projectionName(ir.filename,taken),facade=facadeName(ir.filename,root);
    const entry={ir,file,facade,text:v.source,lineMap:v.lineMap,actionMappings:v.actionMappings,guardChecks:v.guardChecks,durable:v.durable,generatedTypeRanges:v.generatedTypeRanges,handlerParams:v.handlerParams,managed:v.managed};
    files.push(file);projections.set(sourceKey(ir.filename),entry);byName.set(file,entry);byFacade.set(facade,entry);
  }
  // A projection or a Surface file's module by the name it was given:
  // TypeScript keeps that name for a root and for a resolved module.
  const projectionOf=file=>file===undefined?undefined:byName.get(normalize(file));
  const facadeOf=file=>file===undefined?undefined:byFacade.get(normalize(file));
  const opts=createTypeScriptOptions();
  const host=ts.createCompilerHost(opts);
  if(modules){
    host.fileExists=modules.fileExists;
    host.readFile=modules.readFile;
  }
  observeFileHost(host,onDependency);
  const load=host.getSourceFile.bind(host);
  host.getSourceFile=(file,languageVersionOrOptions,...rest)=>{
    const generated=modules?.generated(file);
    if(generated!==undefined)return ts.createSourceFile(file,generated,languageVersionOrOptions,false,ts.ScriptKind.TS);
    const entry=projectionOf(file);
    if(entry)return ts.createSourceFile(file,entry.text,languageVersionOrOptions);
    const surface=facadeOf(file);
    if(surface)return ts.createSourceFile(file,facadeText(surface.ir.filename),languageVersionOrOptions,false,ts.ScriptKind.TS);
    return load(file,languageVersionOrOptions,...rest);
  };
  const reads=new Map(),resolutions=new Map();
  if(onProgram){
    const read=host.readFile;
    host.readFile=file=>{const text=read.call(host,file);reads.set(logicalKey(file),text);return text;};
  }
  const virtuals=new Map([...projections].map(([key,entry])=>[key,entry.file]));
  function resolve(name,containingFile,mode){
    // A Surface file's module re-exports its projection, which nothing else
    // reaches.
    const facade=facadeOf(containingFile);
    if(facade)return {resolvedModule:{resolvedFileName:facade.file,extension:ts.Extension.Mts}};
    const entry=projectionOf(containingFile);
    // A projection's header or a local module that names a Surface file by its
    // .eln path reaches the Surface file's module. Any other path, X.eln.mjs
    // included, names a file on disk, in a header as in a module.
    const surface=/^\.\.?\/.*\.eln$/.test(name)?name:undefined;
    if(surface){
      const target=projections.get(sourceKey(sourceImport(entry?entry.ir.filename:containingFile,surface)));
      return {resolvedModule:target?surfaceResolution(ts,target.facade):undefined};
    }
    // Ordinary TypeScript dependencies resolve from the Surface file's real
    // path, the directory the projection's name is in, against the disk, to
    // the name a program holds the module by (moduleFileName, which a
    // triple-slash reference's name goes before). A relative path in another
    // case than the disk's says so (pathCase).
    const from=entry?sourcePath(entry.ir.filename):sourcePath(containingFile);
    const resolved=resolveModule(name,from,opts,host,mode);
    if(!resolved)return {resolvedModule:undefined};
    return heldModule(resolved,name,from,{root,references,libraries});
  }
  // A specifier the check refuses resolves to no module, as any import
  // TypeScript cannot resolve: its bindings are typed any, so nothing that
  // follows from the refused library is reported, and the TS2307 at the
  // specifier is within the declaration the error stands for (held).
  // So does a .eln path a package's file writes: Elnor reads no Surface file
  // of a package, and what TypeScript says there of the module it cannot
  // find is not the user's to fix.
  const held=new Map();
  const packageSurface=(literal,containingFile)=>/^\.\.?\/.*\.eln$/.test(literal.text)&&!projectionOf(containingFile)&&!facadeOf(containingFile)&&packageModule(containingFile);
  const refusedAt=(literal,containingFile,sourceFile)=>{
    if(!sourceFile)return false;
    if(!packageSurface(literal,containingFile)&&!refusedLiteral?.(literal,containingFile,sourceFile,{projectionOf,facadeOf}))return false;
    const key=sourceKey(containingFile);
    if(!held.has(key))held.set(key,new Set());
    held.get(key).add(literal.getStart(sourceFile)+1);
    return true;
  };
  // A stylesheet or an asset that resolves to no module, refused or not, or
  // to a declaration of its own, is typed by Elnor's module for it
  // (assetResolution).
  host.resolveModuleNameLiterals=(literals,containingFile,redirected,options,sourceFile)=>literals.map(literal=>{
    const name=literal.text,mode=resolutionMode(sourceFile,literal,options);
    let result=refusedAt(literal,containingFile,sourceFile)?{resolvedModule:undefined}:resolve(name,containingFile,mode);
    const asset=assetResolution(name,mode,ts,result.resolvedModule);
    if(asset)result={...result,resolvedModule:asset};
    if(onProgram)resolutions.set(JSON.stringify([logicalKey(containingFile),name]),result.resolvedModule);
    return result;
  });
  const program=ts.createProgram([...roots,...files,...extraFiles],opts,host);
  return {program,host,files,projectionOf,facadeOf,virtuals,reads,resolutions,held};
}
