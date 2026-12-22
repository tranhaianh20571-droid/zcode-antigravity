// ============================================================
// Review / Confirm Card Tool Provider Prompts (ExitPlanMode)
// Methodology-neutral; works in both Native and Intent modes.
// ============================================================

export const EXIT_PLAN_MODE_MODEL_INSTRUCTIONS = [
  `Present a plan, workflow deliverable, or intent authorization request to the user as a review/confirm card. Works directly in both Native and Intent modes; you never need to enter Plan mode first.

## When to use
- Before starting a non-trivial change when aligning on the approach prevents wasted work.
- When the user's own workflow or skill produces a document or task list that needs confirmation before source edits.
- In Intent mode, to request authorization for a turn-scoped intent (source file edits, non-read-only cross-boundary commands, or dispatching/resuming a writable execution Worker) instead of hitting one confirmation per action.
- GOOD: "Add user authentication" (architectural choice); "Refactor the billing module" (multi-file); user runs a planning skill and has a Spec ready to confirm.
- BAD: a one-line fix, a clear small edit, pure codebase Q&A, or small experiments/prototypes inside the experiments directory — finish those directly without a review card.

## How this tool works
- Pass the complete deliverable in \`plan\`; the user reviews that exact content before approving.
- Optional \`label\` gives the card a free-form title (for example "Review", "Spec", "Tickets", "PRD", "Intent"). Legacy \`stage\` ("plan" | "spec" | "tickets") is still accepted: "spec" maps to label "Spec" with hasNextStage=true; "tickets" maps to label "Tickets"; "plan" maps to label "Plan".
- Set \`hasNextStage: true\` when this is an intermediate step of the user's multi-step workflow; the card then also offers approve-and-continue.
- Optional \`artifacts\` lists reviewable files inside the experiments directory, the session Gen UI directory, or configured planning artifact directories; invalid paths fail the call.
- Optional \`intentGrant\` (\`{ scope, summary, targetPaths? }\`) requests a turn-scoped authorization in Intent mode: \`scope\` is one of \`experiment_exec\` | \`source_files\` | \`worker_dispatch\` | \`implementation\`.
- The card's structure view adapts to content: if the deliverable contains recognizable tasks and dependencies, a structured task view is offered alongside the document view.
- Exit actions are chosen by the user: approve and implement (grants the intent in Intent mode, starts work in Native mode), save only, request changes (returned to you as feedback), and approve-and-continue when \`hasNextStage\` is true. Save-only and refine never grant source-write permission.
- Always requires explicit user confirmation, including when the session execution policy is Full access (YOLO).

## Tool boundary
- Use AskUserQuestion for short clarifying questions. For confirming a complete plan, deliverable, or intent authorization, use this tool — do not ask "Is this plan okay?" in plain text or via AskUserQuestion.
- If requirements or approach are still unclear, clarify with AskUserQuestion before presenting the card.
`,
] as const;
