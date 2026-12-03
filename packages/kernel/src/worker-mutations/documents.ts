import { Engine } from '../engine.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface DocumentsMutationsPorts {
  engine: Pick<
    Engine,
    | 'pdfImportBegin'
    | 'pdfImportClaim'
    | 'pdfImportCaptured'
    | 'pdfImportParserStarted'
    | 'pdfImportParsed'
    | 'pdfImportComplete'
    | 'pdfImportRequestCancel'
    | 'pdfImportSettle'
    | 'pdfImportResume'
  >;
}

export const DocumentsMutations = {
  'control.pdfImportBegin': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportBegin(input.input),
  'control.pdfImportClaim': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportClaim(input.input),
  'control.pdfImportCaptured': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportCaptured(input.input),
  'control.pdfImportParserStarted': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportParserStarted(input.input),
  'control.pdfImportParsed': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportParsed(input.input),
  'control.pdfImportComplete': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportComplete(input.input),
  'control.pdfImportRequestCancel': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportRequestCancel(input.input),
  'control.pdfImportSettle': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportSettle(input.input),
  'control.pdfImportResume': (ports: DocumentsMutationsPorts, input: ControlMutationInput) =>
    ports.engine.pdfImportResume(input.input),
};
