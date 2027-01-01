import path from 'node:path';
import {getSystemErrorMap} from 'node:util';

// How Elnor names and words an error a file system call gives, by one rule in
// every tool and on every runtime. Node and Bun give a failed call the same
// errno, but not always the same code or text: Bun spells UNKNOWN as
// EUNKNOWN, and echoes the path as it was passed, where Node gives it with
// the platform's separators. check:project may run on Bun while the editor's
// TypeScript plugin runs on Node, so Elnor goes by the errno, named and
// described as libuv names and describes it (util.getSystemErrorMap, the same
// table in both), and by the path resolved.
let systemErrors;
function systemError(error){
  if(typeof error?.errno!=='number'||typeof error.syscall!=='string')return undefined;
  systemErrors??=getSystemErrorMap();
  return systemErrors.get(error.errno);
}
// The code of an error: for a system error, the name of its errno (ENOENT,
// EPERM, UNKNOWN…); otherwise the code it carries.
export function fsErrorCode(error){return systemError(error)?.[0]??error?.code;}
// The message of an error: for a system error, `CODE: description, syscall
// 'path'`, the path resolved (on Windows, with backslashes), as Node words
// it; otherwise the message it carries.
export function fsErrorMessage(error){
  const known=systemError(error);
  if(!known)return error?.message??String(error);
  return `${known[0]}: ${known[1]}, ${error.syscall}${typeof error.path==='string'?` '${path.resolve(error.path)}'`:''}`;
}
