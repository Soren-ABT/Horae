import {
  EnableUserResearchInputSchema,
  GetUserResearchInputSchema,
  ProposeUserResearchInputSchema,
  PatchUserResearchInputSchema,
  CheckUserResearchInputSchema,
  ReadUserResearchInputSchema,
  type UserResearchView,
} from '../../../contracts/src/research.js';
import { GetUserResearchSourcesInputSchema } from '../../../contracts/src/research-source-query.js';
import { KernelClient } from '../../../kernel/src/index.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface ResearchPorts {
  client: Pick<KernelClient, 'request'>;
  receipt: (identity: Identity) => Promise<Receipt>;
  changed: () => void;
}
async function handleGetUserResearch(ports: ResearchPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userResearchGet', GetUserResearchInputSchema.parse(raw));
}
async function handleReadUserResearch(ports: ResearchPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userResearchRead', ReadUserResearchInputSchema.parse(raw));
}
async function handleGetUserResearchSources(ports: ResearchPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.userResearchSources',
    GetUserResearchSourcesInputSchema.parse(raw),
  );
}
async function handleEnableUserResearch(
  ports: ResearchPorts,
  method:
    | 'desktop.enableUserResearch'
    | 'desktop.proposeUserResearch'
    | 'desktop.patchUserResearch'
    | 'desktop.checkUserResearch',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.enableUserResearch'
      ? EnableUserResearchInputSchema.parse(raw)
      : method === 'desktop.proposeUserResearch'
        ? ProposeUserResearchInputSchema.parse(raw)
        : method === 'desktop.patchUserResearch'
          ? PatchUserResearchInputSchema.parse(raw)
          : CheckUserResearchInputSchema.parse(raw);
  const kind =
    method === 'desktop.enableUserResearch'
      ? 'control.userResearchEnable'
      : method === 'desktop.proposeUserResearch'
        ? 'control.userResearchPropose'
        : method === 'desktop.patchUserResearch'
          ? 'control.userResearchPatch'
          : 'control.userResearchCheck';
  let result: UserResearchView;
  try {
    result = (
      await ports.client.request<Applied<UserResearchView>>(kind, {
        ...identity!,
        input,
      })
    ).result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    result = prior.result as UserResearchView;
  }
  ports.changed();
  return result;
}
export const ResearchEndpoints = {
  'desktop.getUserResearch': handleGetUserResearch,
  'desktop.readUserResearch': handleReadUserResearch,
  'desktop.getUserResearchSources': handleGetUserResearchSources,
  'desktop.enableUserResearch': (
    ports: ResearchPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserResearch(ports, 'desktop.enableUserResearch', raw, identity),
  'desktop.proposeUserResearch': (
    ports: ResearchPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserResearch(ports, 'desktop.proposeUserResearch', raw, identity),
  'desktop.patchUserResearch': (
    ports: ResearchPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserResearch(ports, 'desktop.patchUserResearch', raw, identity),
  'desktop.checkUserResearch': (
    ports: ResearchPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserResearch(ports, 'desktop.checkUserResearch', raw, identity),
};
