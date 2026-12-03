import { type LookupFunction, isIP } from 'node:net';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createUnzip } from 'node:zlib';
import { HoraeError } from '../../contracts/src/index.js';
import type { NetFetchDeps } from '../../kernel/src/net-fetch.js';

/** Receives the actor-authorized, validated address set for each individual redirect hop. */
export const fetchAuthorizedHttps: NetFetchDeps['fetch'] = (url, { addresses, signal }) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const ips = [...new Set(addresses)].map((address) => ({ address, family: isIP(address) }));
    if (
      target.protocol !== 'https:' ||
      !ips.length ||
      ips.some(({ family }) => family !== 4 && family !== 6)
    ) {
      reject(new HoraeError('NET_BAD_TARGET', 'The requested network target is invalid.'));
      return;
    }
    const lookup: LookupFunction = (_hostname, options, callback) => {
      const applicable = options.family
        ? ips.filter(({ family }) => family === options.family)
        : ips;
      const first = applicable[0];
      if (!first) callback(new Error('NET_RESOLUTION_FAILED'), '', 0);
      else if (options.all) callback(null, applicable);
      else callback(null, first.address, first.family);
    };
    const connection = request(
      target,
      {
        agent: false,
        lookup,
        signal,
        method: 'GET',
        headers: { 'accept-encoding': 'gzip, deflate, br', accept: '*/*' },
      },
      (response) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers))
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        const encoding = headers.get('content-encoding')?.trim().toLowerCase();
        const redirect = (response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400;
        const decoder = redirect
          ? null
          : encoding === 'gzip' || encoding === 'x-gzip'
            ? createGunzip()
            : encoding === 'deflate'
              ? createUnzip()
              : encoding === 'br'
                ? createBrotliDecompress()
                : null;
        if (!decoder && !redirect && encoding && encoding !== 'identity') {
          response.destroy();
          reject(
            new HoraeError(
              'NET_CONTENT_ENCODING_FORBIDDEN',
              'The response uses an unsupported content encoding.',
            ),
          );
          return;
        }
        if (decoder) {
          headers.delete('content-length');
          response.once('error', (error) => decoder.destroy(error));
          decoder.once('close', () => response.destroy());
          response.pipe(decoder);
        }
        const stream = Readable.toWeb(decoder ?? response) as ReadableStream<Uint8Array>;
        resolve({
          status: response.statusCode ?? 0,
          url,
          headers,
          body: stream,
          arrayBuffer: () => new Response(stream).arrayBuffer(),
        });
      },
    );
    connection.once('error', reject);
    connection.end();
  });
