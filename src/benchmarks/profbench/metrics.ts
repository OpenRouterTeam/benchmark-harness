export interface JudgeRating {
  readonly pred: boolean;
  readonly human: boolean;
}

function classF1(ratings: readonly JudgeRating[], cls: boolean): number {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const { pred, human } of ratings) {
    if (pred === cls && human === cls) {
      tp++;
    } else if (pred === cls) {
      fp++;
    } else if (human === cls) {
      fn++;
    }
  }
  const denominator = 2 * tp + fp + fn;
  return denominator === 0 ? 0 : (2 * tp) / denominator;
}

export function macroF1(ratings: readonly JudgeRating[]): number {
  const classes = [true, false].filter((cls) =>
    ratings.some((r) => r.pred === cls || r.human === cls)
  );
  return (
    classes.reduce((sum, cls) => sum + classF1(ratings, cls), 0) /
    classes.length
  );
}

export function meanPredictionError(ratings: readonly JudgeRating[]): number {
  return (
    ratings.reduce((sum, r) => sum + Number(r.pred) - Number(r.human), 0) /
    ratings.length
  );
}

export function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}
