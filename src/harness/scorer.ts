import { Service } from "effect/Context";
import type { Effect } from "effect/Effect";

import type { ModelError, Score, SolverError, Target, TaskState } from "./core";

export type ScorerService = (
  state: TaskState,
  target: Target
) => Effect<Score, ModelError | SolverError>;

export class Scorer extends Service<Scorer, ScorerService>()(
  "@openrouter/bench-harness/scorer"
) {}
