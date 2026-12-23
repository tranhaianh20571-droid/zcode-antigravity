// ============================================================
// Plan / Deliverable Presentation Card Tool Provider Prompts (ExitPlanMode)
// Non-blocking display card; methodology-neutral; works in both Native and Intent modes.
// ============================================================

export const EXIT_PLAN_MODE_MODEL_INSTRUCTIONS = [
  `Present a plan, workflow deliverable, or document as a highlighted non-blocking card in the conversation. Works directly in both Native and Intent modes; you never need to enter Plan mode first.

## When to use
- Before starting a non-trivial change when aligning on the approach prevents wasted work.
- When the user's own workflow or skill produces a document, spec, design, or task list to review before source edits.
- GOOD: "Add user authentication" (architectural choice); "Refactor the billing module" (multi-file); user runs a planning skill and has a Spec or Tickets ready to review.
- BAD: a one-line fix, a clear small edit, pure codebase Q&A, or small experiments/prototypes inside the experiments directory — finish those directly without a display card.

## How this tool works
- Pass the complete deliverable in \`plan\`; the card renders that exact Markdown in the conversation, fully expanded by default.
- Optional \`label\` gives the card a single free-form title (for example "Plan", "Spec", "Tickets", "PRD", "Design"). Legacy \`stage\` ("plan" | "spec" | "tickets") is still accepted for compatibility: "plan" maps to "Plan", "spec" maps to "Spec", "tickets" maps to "Tickets"; missing labels default to "Plan".
- Optional \`artifacts\` lists read-only files to reference from the card: any existing file inside the workspace, the experiments directory, or the session Gen UI directory. Missing, directory, or out-of-workspace paths fail the call.
- This tool is non-blocking: it shows the card and ends your turn immediately. The user then replies naturally in the conversation ("Looks good, start with step 2" or "Change step 3"). Do not claim the user approved anything, do not tell the user to click an approval button, and do not start implementing or editing source files in the same turn.
- Legacy fields \`hasNextStage\` and \`intentGrant\` are still accepted for compatibility but have no effect: there are no approval buttons and no intent grants. In Intent mode, direct project edits outside the experiments directory or session Gen UI directory are denied (delegate them to an execution Worker through Agent), the first non-read-only command in a turn asks once to run commands for that turn, and each writable Worker dispatch or resume asks for confirmation.
- No confirmation step blocks this tool in any execution policy.

## Tool boundary
- Use AskUserQuestion for short clarifying questions with options. For presenting a complete plan, deliverable, or artifact to review, use this tool — do not ask "Is this plan okay?" in plain text or through AskUserQuestion.
- If requirements or approach are still unclear, clarify with AskUserQuestion before presenting the card.
`,
] as const;
