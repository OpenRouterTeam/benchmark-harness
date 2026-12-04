export const PROFBENCH_GRADER_PROMPTS = ["upstream", "verified"] as const;
export type ProfbenchGraderPrompt = (typeof PROFBENCH_GRADER_PROMPTS)[number];
