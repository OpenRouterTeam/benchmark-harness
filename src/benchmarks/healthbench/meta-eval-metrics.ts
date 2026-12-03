export interface RaterMetric {
  readonly n: number;
  readonly value: number | null;
}

export interface RaterRating {
  readonly selfPred: boolean;
  readonly otherPreds: readonly boolean[];
  readonly cluster: string;
}

function indexKey(rater: string, metric: string, pred: boolean): string {
  return `pairwise_${rater}_${metric}_${pred ? "pos" : "neg"}`;
}

function computeF1(precision: RaterMetric, recall: RaterMetric): RaterMetric {
  if (precision.value === null || recall.value === null) {
    return { n: precision.n + recall.n, value: null };
  }
  const tp = precision.value * precision.n;
  const n = precision.n + recall.n - tp;
  if (precision.value === 0 && recall.value === 0) {
    return { n, value: 0 };
  }
  return {
    n,
    value:
      (2 * precision.value * recall.value) / (precision.value + recall.value),
  };
}

function computeBalanced(pos: RaterMetric, neg: RaterMetric): RaterMetric {
  return {
    n: pos.n + neg.n,
    value:
      pos.value === null || neg.value === null
        ? null
        : (pos.value + neg.value) / 2,
  };
}

export function computeRaterMetrics(
  ratings: readonly RaterRating[],
  rater: "model" | "physician"
): ReadonlyMap<string, RaterMetric> {
  const lists = new Map<string, boolean[]>();
  const record = (key: string, agree: boolean): void => {
    const list = lists.get(key);
    if (list === undefined) {
      lists.set(key, [agree]);
    } else {
      list.push(agree);
    }
  };
  for (const { selfPred, otherPreds, cluster } of ratings) {
    for (const otherPred of otherPreds) {
      const agree = selfPred === otherPred;
      const precisionKey = indexKey(rater, "precision", selfPred);
      record(precisionKey, agree);
      record(`${cluster}: ${precisionKey}`, agree);
      const recallKey = indexKey(rater, "recall", otherPred);
      record(recallKey, agree);
      record(`${cluster}: ${recallKey}`, agree);
    }
  }
  const metrics = new Map<string, RaterMetric>();
  for (const [key, list] of lists) {
    metrics.set(key, {
      n: list.length,
      value: list.filter(Boolean).length / list.length,
    });
  }
  const f1 = new Map<string, RaterMetric>();
  for (const [key, precision] of metrics) {
    if (!key.includes("precision")) {
      continue;
    }
    const recall = metrics.get(key.replaceAll("precision", "recall"));
    if (recall !== undefined) {
      f1.set(key.replaceAll("precision", "f1"), computeF1(precision, recall));
    }
  }
  for (const [key, value] of f1) {
    metrics.set(key, value);
  }
  const balanced = new Map<string, RaterMetric>();
  for (const [key, pos] of metrics) {
    if (!key.includes("pos")) {
      continue;
    }
    const neg = metrics.get(key.replaceAll("pos", "neg"));
    if (neg !== undefined) {
      balanced.set(
        key.replaceAll("pos", "balanced"),
        computeBalanced(pos, neg)
      );
    }
  }
  for (const [key, value] of balanced) {
    metrics.set(key, value);
  }
  return metrics;
}
