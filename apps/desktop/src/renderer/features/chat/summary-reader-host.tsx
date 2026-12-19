import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { SummaryProps } from './summary-disclosure.js';
import type { ReadingPlaces } from './summary-reading-place.js';
import { SummaryReader } from './summary-reader.js';

type Document = SummaryProps & { keyId: string };
const Reader = createContext<{
  keyId?: string | undefined;
  show: (doc: Document) => void;
  release: (keyId: string) => void;
} | null>(null);

// Keep a single reader above the changing transcript rows. When a live
// operation settles into a grouped tool stage the new row takes ownership
// in the same commit. No content survives leaving the task.
export function SummaryReaderHost({ children }: { children: ReactNode }) {
  const [doc, setDoc] = useState<Document>();
  const keyId = doc?.keyId;
  const timer = useRef(0);
  const [places] = useState<ReadingPlaces>(() => new Map());
  const controller = useMemo(
    () => ({
      keyId,
      show: (next: Document) => {
        clearTimeout(timer.current);
        setDoc(next);
      },
      release: (key: string) => {
        clearTimeout(timer.current);
        timer.current = window.setTimeout(
          () => setDoc((old) => (old?.keyId === key ? undefined : old)),
          0,
        );
      },
    }),
    [keyId],
  );
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  return (
    <Reader.Provider value={controller}>
      {children}
      {doc && (
        <SummaryReader key={doc.keyId} places={places} {...doc} close={() => setDoc(undefined)} />
      )}
    </Reader.Provider>
  );
}

export function useSummaryReader({ operationId, text, thinking = false, truncated }: SummaryProps) {
  const host = useContext(Reader);
  const id = useId();
  const keyId = operationId ?? id;
  const active = host?.keyId === keyId;
  useLayoutEffect(() => {
    if (!active || !host) return;
    host.show({ keyId, text, thinking, truncated });
  }, [active, host, keyId, text, thinking, truncated]);
  useLayoutEffect(() => {
    if (active && host) return () => host.release(keyId);
  }, [active, host, keyId]);
  return { active, openReader: () => host?.show({ keyId, text, thinking, truncated }) };
}
