import { readFile } from "node:fs/promises";

import {
  cached,
  fail,
  flatMap,
  map,
  runSync,
  succeed as effectSucceed,
  tryPromise,
} from "effect/Effect";
import type { Effect } from "effect/Effect";
import type { Layer } from "effect/Layer";
import { succeed } from "effect/Layer";
import * as Result from "effect/Result";
import { fromArray, unwrap } from "effect/Stream";

import type { Sample } from "../../../harness/core";
import { DatasetError } from "../../../harness/core";
import { Dataset } from "../../../harness/dataset";
import { parseSchema } from "../../../internal/zod";
import type { ClaimTask } from "./task";
import { ClaimTaskSchema } from "./task";

export const CLAIMCHECK_TASK_METADATA_KEY = "claimcheck_task" as const;

export function parseClaimTasks(
  text: string
): Result.Result<readonly ClaimTask[], string> {
  const tasks: ClaimTask[] = [];
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  for (const [index, line] of lines.entries()) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return Result.fail(`line ${index + 1}: invalid JSON`);
    }
    const parsed = parseSchema(ClaimTaskSchema, raw);
    if (Result.isFailure(parsed)) {
      return Result.fail(`line ${index + 1}: ${parsed.failure.message}`);
    }
    tasks.push(parsed.success);
  }
  return Result.succeed(tasks);
}

export function claimTaskToSample(task: ClaimTask): Sample {
  return {
    id: `search_claimcheck-${task.id}`,
    input: task.question,
    target: { text: "" },
    metadata: { [CLAIMCHECK_TASK_METADATA_KEY]: task },
  };
}

export function makeClaimcheckDatasetLayer(
  tasksPath: string | undefined
): Layer<Dataset> {
  const load: Effect<readonly Sample[], DatasetError> = tryPromise({
    try: async () => {
      if (tasksPath === undefined) {
        throw new Error("search_claimcheck requires the tasksPath option");
      }
      return await readFile(tasksPath, "utf8");
    },
    catch: (error) => new DatasetError({ message: String(error) }),
  }).pipe(
    flatMap((text) => {
      const parsed = parseClaimTasks(text);
      return Result.isFailure(parsed)
        ? fail(new DatasetError({ message: parsed.failure }))
        : effectSucceed(parsed.success.map(claimTaskToSample));
    })
  );
  const samples = runSync(cached(load));
  return succeed(
    Dataset,
    Dataset.of({
      size: samples.pipe(map((rows) => rows.length)),
      stream: (opts) =>
        unwrap(
          samples.pipe(
            map((rows) => fromArray(rows.slice(opts?.start ?? 0, opts?.end)))
          )
        ),
    })
  );
}
