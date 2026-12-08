export const PROFBENCH_GRADER_PROMPTS = ["upstream", "verified"] as const;
export type ProfbenchGraderPrompt = (typeof PROFBENCH_GRADER_PROMPTS)[number];
export const PROFBENCH_JUDGE_SOLVERS = ["chat", "decisions"] as const;
export type ProfbenchJudgeSolver = (typeof PROFBENCH_JUDGE_SOLVERS)[number];
