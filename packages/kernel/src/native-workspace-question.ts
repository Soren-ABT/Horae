import type { WorkProposal } from '../../contracts/src/user-task.js';
import type {
  NativeCompletion,
  NativeToolDeclaration,
} from '../../providers/src/native-conversation.js';

export const NATIVE_WORKSPACE_QUESTION = 'horae_request_workspace';
export const workspaceQuestionDeclaration: NativeToolDeclaration = {
  name: NATIVE_WORKSPACE_QUESTION,
  description:
    'Ask the user to choose a project or review missing file access. Call alone only when necessary for the requested file work. No access is granted and no files are changed by this question.',
  parameters: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description:
          'Short question in the user’s language explaining the missing project or write access.',
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
};

// This control has no path, capability, or decision argument. Only the desktop
// can bind a real project and only an independently issued action can write it.
export function workspaceQuestionProposal(
  calls: NativeCompletion['calls'],
  advertised: readonly string[],
  frontier: WorkProposal['frontier'],
): WorkProposal {
  const call = calls[0];
  const args = call?.arguments;
  const question =
    args &&
    typeof args === 'object' &&
    !Array.isArray(args) &&
    Object.keys(args).length === 1 &&
    'question' in args &&
    typeof args.question === 'string'
      ? args.question.trim()
      : '';
  if (
    calls.length !== 1 ||
    call?.notDeclared ||
    !advertised.includes(NATIVE_WORKSPACE_QUESTION) ||
    !question ||
    question.length > 2000
  )
    return {
      version: 1,
      kind: 'progress',
      message:
        'Workspace question rejected. Use only an advertised function on its own with a single question.',
      frontier,
    };
  return {
    version: 1,
    kind: 'needs_input',
    message: question,
    frontier,
    question: {
      prompt: question,
      multiSelect: false,
      allowCustom: false,
      options: [
        { id: 'workspace_access', label: 'Review project access' },
        { id: 'keep_read_only', label: 'Keep read-only' },
      ],
    },
  };
}
