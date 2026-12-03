import { canonicalJson } from '../../contracts/src/index.js';
import {
  ProgramBrokerRequestSchema,
  programBrokerPolicy,
  type ProgramBrokerConfig,
  type ProgramBrokerResponse,
} from '../../contracts/src/program-broker.js';
/** Serial NDJSON requests; container output is never executed as host code. */
export class ProgramMessageStream {
  private pending = Buffer.alloc(0);
  private count = 0;
  private readonly policy: ReturnType<typeof programBrokerPolicy>;
  constructor(
    private jobId: string,
    private handle: (input: unknown) => Promise<ProgramBrokerResponse>,
    config: ProgramBrokerConfig = true,
  ) {
    this.policy = programBrokerPolicy(config);
  }
  async feed(chunk: Buffer, write: (data: Buffer) => Promise<void>) {
    this.pending = Buffer.concat([this.pending, chunk]);
    for (;;) {
      const end = this.pending.indexOf(10);
      if (end < 0) {
        if (this.pending.length > this.policy.maxRequestBytes) throw new Error('BROKER_LINE_LIMIT');
        return;
      }
      if (end > this.policy.maxRequestBytes || ++this.count > this.policy.maxRequests)
        throw new Error('BROKER_REQUEST_LIMIT');
      const line = this.pending.subarray(0, end);
      this.pending = this.pending.subarray(end + 1);
      const request = ProgramBrokerRequestSchema.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)),
      );
      if (request.programJobId !== this.jobId) throw new Error('BROKER_JOB_MISMATCH');
      const response = await this.handle(request),
        bytes = Buffer.from(canonicalJson(response) + '\n');
      if (bytes.length > this.policy.maxResponseBytes + 1) throw new Error('BROKER_RESPONSE_LIMIT');
      await write(bytes);
    }
  }
  finish() {
    if (this.pending.length) throw new Error('BROKER_INCOMPLETE_MESSAGE');
  }
}

export interface ProgramBrokerPort {
  request(input: unknown): Promise<ProgramBrokerResponse>;
  canContinue(): Promise<boolean>;
}

export function guardedProgramStream(
  { jobId, programBroker }: { jobId: string; programBroker?: ProgramBrokerConfig | undefined },
  broker: ProgramBrokerPort,
  inspect: () => Promise<{ state: string }>,
) {
  return new ProgramMessageStream(
    jobId,
    async (request) => {
      if ((await inspect()).state !== 'RUNNING' || !(await broker.canContinue()))
        throw new Error('BROKER_ADMISSION_CLOSED');
      return broker.request(request);
    },
    programBroker,
  );
}
