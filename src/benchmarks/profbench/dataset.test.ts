import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { flatMap, provide, runPromise } from "effect/Effect";
import { runCollect } from "effect/Stream";

import { resolveCacheStore } from "../../datasets/cache-store";
import { encodeCacheKeySegment } from "../../datasets/local-cache";
import { Dataset } from "../../harness/dataset";
import {
  makeProfbenchDatasetLayer,
  makeProfbenchJudgeDatasetLayer,
  PROFBENCH_DATASET,
  PROFBENCH_TASKS,
  profbenchJudgeSamples,
  profbenchReportSamples,
} from "./dataset";

const ROW = {
  task_id: "Fin-0",
  domain: "Finance MBA",
  prompt: "Value the company.",
  o3_response: "o3 report",
  grok4_response: "grok report",
  "r1-0528_response": "r1 report",
  rubrics: [
    {
      criterion_description: "Uses a DCF",
      criterion_weight: "Critical",
      criterion_type: ["Reasoning"],
      o3_fulfilment: true,
      grok4_fulfilment: false,
      "r1-0528_fulfilment": true,
    },
    {
      criterion_description: "Is concise",
      criterion_weight: "Additional",
      criterion_type: ["Style"],
      o3_fulfilment: false,
      grok4_fulfilment: false,
      "r1-0528_fulfilment": true,
    },
  ],
};

function page(row: Readonly<Record<string, unknown>>) {
  return { rows: [{ row_idx: 0, row }], num_rows_total: 1 };
}

describe("ProfBench dataset cache", () => {
  const cacheEnv = {
    BENCH_DATASET_CACHE_DIR: process.env.BENCH_DATASET_CACHE_DIR,
    BENCH_DATASET_CACHE_BACKEND: process.env.BENCH_DATASET_CACHE_BACKEND,
    BENCH_DATASET_CACHE_DISABLE: process.env.BENCH_DATASET_CACHE_DISABLE,
    BENCH_HF_CACHE_TTL_MS: process.env.BENCH_HF_CACHE_TTL_MS,
    HF_TOKEN: process.env.HF_TOKEN,
  };
  const key = join(
    "hf",
    "anon",
    encodeCacheKeySegment(PROFBENCH_DATASET),
    "default",
    "test",
    "HEAD",
    `0-${PROFBENCH_TASKS}.json`
  );
  let cacheDir: string;
  let originalFetch: typeof fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    cacheDir = await mkdtemp(join(tmpdir(), "profbench-cache-"));
    process.env.BENCH_DATASET_CACHE_DIR = cacheDir;
    process.env.BENCH_DATASET_CACHE_BACKEND = "disk";
    delete process.env.BENCH_DATASET_CACHE_DISABLE;
    delete process.env.BENCH_HF_CACHE_TTL_MS;
    delete process.env.HF_TOKEN;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(cacheEnv)) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name);
      } else {
        process.env[name] = value;
      }
    }
    await rm(cacheDir, { recursive: true, force: true });
  });

  const load = (layer: ReturnType<typeof makeProfbenchDatasetLayer>) =>
    runPromise(
      Dataset.pipe(
        flatMap((dataset) => runCollect(dataset.stream({ start: 0, end: 1 }))),
        provide(layer)
      )
    );

  it("does not cache invalid rows and serves the recovered page to both benchmarks", async () => {
    const store = resolveCacheStore();
    let body = page({ task_id: ROW.task_id });
    let requests = 0;
    globalThis.fetch = async (input, init) => {
      const url = new URL(new Request(input, init).url);
      expect(url.pathname).toBe("/rows");
      expect(url.searchParams.get("dataset")).toBe(PROFBENCH_DATASET);
      requests += 1;
      return Response.json(body);
    };

    await expect(load(makeProfbenchDatasetLayer())).rejects.toThrow();
    expect(await store.readJson(key)).toBeUndefined();
    body = page(ROW);
    expect(await load(makeProfbenchDatasetLayer())).toEqual(
      profbenchReportSamples(ROW)
    );
    expect(await load(makeProfbenchJudgeDatasetLayer())).toEqual(
      profbenchJudgeSamples(ROW).slice(0, 1)
    );
    expect(requests).toBe(2);
  });

  it.each(["fresh", "stale"])(
    "ignores an invalid %s cached page even when the refresh fails",
    async (freshness) => {
      const store = resolveCacheStore();
      await store.writeJson(key, page({ task_id: ROW.task_id }));
      if (freshness === "stale") {
        await utimes(join(cacheDir, key), 0, 0);
      }
      let origin = new Response("Unavailable", { status: 503 });
      let requests = 0;
      globalThis.fetch = async () => {
        requests += 1;
        return origin;
      };

      await expect(
        load(makeProfbenchDatasetLayer({ maxRetries: 0 }))
      ).rejects.toThrow("HF /rows request failed");
      expect(requests).toBe(1);
      origin = Response.json(page(ROW));
      expect(await load(makeProfbenchDatasetLayer())).toEqual(
        profbenchReportSamples(ROW)
      );
      expect(requests).toBe(2);
    }
  );
});

describe("profbenchReportSamples", () => {
  it("maps weight classes to upstream scales", () => {
    const [sample] = profbenchReportSamples(ROW);
    expect(sample?.input).toBe("Value the company.");
    expect(sample?.metadata).toMatchObject({
      taskId: "Fin-0",
      rubric: [
        { description: "Uses a DCF", weight: 4, types: ["Reasoning"] },
        { description: "Is concise", weight: 1, types: ["Style"] },
      ],
    });
  });

  it("rejects rows with unknown weight classes", () => {
    const bad = {
      ...ROW,
      rubrics: [{ ...ROW.rubrics[0], criterion_weight: "Huge" }],
    };
    expect(() => profbenchReportSamples(bad)).toThrow("invalid ProfBench row");
  });
});

describe("profbenchJudgeSamples", () => {
  it("emits one sample per response and criterion with the upstream prompt", () => {
    const samples = profbenchJudgeSamples(ROW);
    expect(samples).toHaveLength(6);
    const grok = samples.find((s) => s.id === "profbench-judge-Fin-0-grok4-0");
    expect(grok?.input).toBe(
      "Response:\n\ngrok report\n\nEvaluate whether the response above satisfies this criterion: Uses a DCF. Set met to true if the criterion is satisfied and false if it is not."
    );
    const withTask = profbenchJudgeSamples(ROW, true)[0];
    expect(withTask?.input).toStartWith(
      "Task:\n\nValue the company.\n\nResponse:\n\no3 report"
    );
    const verified = profbenchJudgeSamples(ROW, false, "verified")[0];
    expect(verified?.input).toContain("Avoid two opposite mistakes");
    expect(verified?.input).toEndWith(
      "Set met to true if the criterion is satisfied and false if it is not."
    );
    expect(grok?.metadata).toMatchObject({
      responseModel: "grok4",
      humanLabel: false,
    });
  });
});
