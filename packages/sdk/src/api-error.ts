export class HoraeApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HoraeApiError';
  }
}

export function protocolError(message: string): HoraeApiError {
  return new HoraeApiError(502, 'INVALID_CONTROL_RESPONSE', message);
}
