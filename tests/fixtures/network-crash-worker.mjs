import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';

const [directory, phase] = process.argv.slice(2);
try {
  const client = await KernelClient.open(directory, { leaseMs: 1000 });
  let input;
  const service = new DesktopService(client, directory, () => {}, undefined, false, {
    network: {
      resolve: async () => ['93.184.216.34'],
      fetch: async () => {
        appendFileSync(join(directory, 'offline-sends.log'), 'sent\n');
        process.send({ input, phase: 'released' });
        return new Promise(() => {});
      },
    },
  });
  const task = await service.handle('desktop.createTask', { mode: 'general', budgetLimit: 20 });
  await service.handle('desktop.enableUserNetwork', {
    taskId: task.task.id,
    expectedRevision: task.task.revision,
    domains: ['public.example.test'],
  });
  input = {
    taskId: task.task.id,
    operationId: 'crash-original',
    url: 'https://public.example.test/',
  };
  if (phase === 'prepared') {
    await client.request('network.prepare', input);
    process.send({ input, phase });
  } else {
    void service
      .handle('desktop.startNetFetch', input)
      .catch((error) => process.send({ error: error.message }));
  }
  setInterval(() => {}, 1000);
} catch (error) {
  process.send({ error: error.message });
  process.exitCode = 1;
}
