/** A clean HTTP EOF may follow a complete final data line on compatible SSE endpoints. */
export function closeSseTail(response: Response): Response {
  if (
    !response.ok ||
    !response.body ||
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
      'text/event-stream'
  )
    return response;
  let tail = '';
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        tail = (tail + String.fromCharCode(...chunk.subarray(-4))).slice(-4);
        controller.enqueue(chunk);
      },
      // A broken connection or an aborted read never flushes this transform.
      flush(controller) {
        if (tail && !/(?:\r\n\r\n|\n\n|\r\r)$/.test(tail))
          controller.enqueue(Uint8Array.of(10, 10));
      },
    }),
  );
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
