import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:net';

// A system's ephemeral range may include ports blocked by Fetch. Bind the
// fixture itself in the dynamic/private range so no second bind can race it.
export async function listenHttpFixture(server: Server): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), '127.0.0.1');
      await once(server, 'listening');
      return;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (attempt >= 15 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error;
    }
  }
}
