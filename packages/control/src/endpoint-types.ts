export interface Identity {
  id: string;
  hash: string;
}
export interface Applied<T> {
  result: T;
  applied: boolean;
}
export type Receipt = { found: false } | { found: true; result: unknown };
export type EndpointHandler = (
  raw: unknown,
  identity: Identity | undefined,
  mutationId: string,
) => Promise<unknown>;
export type EndpointDefinition<P> = (
  ports: P,
  raw: unknown,
  identity: Identity | undefined,
  mutationId: string,
) => Promise<unknown>;
export function bindEndpoints<P, K extends string>(
  definitions: Record<K, EndpointDefinition<P>>,
  ports: P,
): Record<K, EndpointHandler> {
  return Object.fromEntries(
    Object.entries(definitions).map(([key, endpoint]) => [
      key,
      (raw: unknown, identity: Identity | undefined, mutationId: string) =>
        (endpoint as EndpointDefinition<P>)(ports, raw, identity, mutationId),
    ]),
  ) as Record<K, EndpointHandler>;
}
