import type { HistoryImportAuthority } from '../history-import.js';

type Ports = { history: HistoryImportAuthority };
export const HistoryImportRequests = {
  'history.import': (ports: Ports, raw?: unknown) => ports.history.add(raw),
  'history.importReport': (ports: Ports, raw?: unknown) => ports.history.get(raw),
  'history.attachment': (ports: Ports, raw?: unknown) => ports.history.attachment(raw),
};
