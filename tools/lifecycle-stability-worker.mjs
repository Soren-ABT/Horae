import { getHeapStatistics } from 'node:v8';
import { workerData } from 'node:worker_threads';

// This auxiliary port belongs only to the experiment. The product's parentPort
// and real worker module are untouched; no diagnostics request enters its queue.
const port = workerData.telemetryPort;
port.on('message', ({ id }) => {
  const activeResources = {};
  for (const name of process.getActiveResourcesInfo())
    activeResources[name] = (activeResources[name] ?? 0) + 1;
  port.postMessage({
    id,
    memory: process.memoryUsage(),
    heap: getHeapStatistics(),
    activeResources,
  });
});
port.unref();
await import(workerData.applicationWorker);
