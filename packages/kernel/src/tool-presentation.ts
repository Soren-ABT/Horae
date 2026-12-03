/**
 * Kernel import point for the shared presentation projection.
 *
 * The function itself lives in contracts so the desktop proposal card and the
 * activity rows are produced by the same code. Re-exported here because the
 * activity state already depends on this module path.
 */
export {
  presentToolCall,
  activityKindFor as activityKind,
  type PresentableCall,
  type ToolCallPresentation,
} from '../../contracts/src/tool-presentation.js';
