import {
  useApiConnectionEditorController,
  type ApiConnectionEditorProps,
} from './api-connection-editor-controller.js';
import { ApiConnectionEditorView } from './api-connection-editor-view.js';

export function ApiConnectionEditor(props: ApiConnectionEditorProps) {
  return <ApiConnectionEditorView {...useApiConnectionEditorController(props)} />;
}
