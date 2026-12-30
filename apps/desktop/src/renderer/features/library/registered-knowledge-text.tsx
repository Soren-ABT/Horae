import {
  useRegisteredTextBodyController,
  type RegisteredTextBodyProps,
} from './registered-knowledge-text-controller.js';
import { RegisteredTextBodyView } from './registered-knowledge-text-view.js';

import { readerIdentity } from './knowledge-reader-types.js';

export function RegisteredKnowledgeText(props: RegisteredTextBodyProps) {
  return (
    <RegisteredTextBody
      key={JSON.stringify([readerIdentity(props), props.pageIndex, props.startBytes])}
      {...props}
    />
  );
}

export function RegisteredTextBody(props: RegisteredTextBodyProps) {
  return <RegisteredTextBodyView {...useRegisteredTextBodyController(props)} />;
}
