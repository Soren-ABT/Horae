// Keep the ordinary packet byte stable. A coding Chat with no applicable
// exposure can omit only the guidance for the two unavailable item schemas.
const notes =
  'Optional memoryUpdates persist source-bound notes; omitted metadata is preserved and clearFields explicitly clears it. Cite loaded content only and use exact expectedVersion.';
const adoption =
  ' Declare memoryApplications only for methods or facts actually adopted, with checked and unknown conditions. Use memoryFeedback for observed outcomes and counterexamples.';
const precedence =
  ' Exposure alone is not adoption. Current explicit instructions, task exceptions, project conventions, then personal defaults determine preference precedence. Foreign cases require current objects and parameters. Planned dates do not prove completion.';

export const memoryPolicy = notes + adoption + precedence;
export const memoryPolicyWithoutApplications = notes + precedence;
