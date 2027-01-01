import {parentPort, workerData} from 'node:worker_threads';
import {compileEntry} from './vite-build.mjs';

// Keep TypeScript and the package cache warm between saves without blocking
// the server that still serves the last good build.
const packageCache = {};
parentPort.on('message', () => {
  parentPort.postMessage(compileEntry(workerData, packageCache));
});
