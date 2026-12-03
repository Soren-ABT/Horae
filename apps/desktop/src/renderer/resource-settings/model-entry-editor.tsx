import {
  useModelEntryEditorController,
  type ModelEntryEditorProps,
} from './model-entry-editor-controller.js';
import { ModelEntryEditorView } from './model-entry-editor-view.js';

export function ModelEntryEditor(props: ModelEntryEditorProps) {
  return <ModelEntryEditorView {...useModelEntryEditorController(props)} />;
}
