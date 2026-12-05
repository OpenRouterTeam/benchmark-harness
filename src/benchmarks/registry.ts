import { DRACO_BENCHMARK } from "./draco/benchmark";
import { GPQA_BENCHMARK } from "./gpqa";
import { IFSTRUCT_BENCHMARK } from "./ifstruct/benchmark";
import { MMLU_PRO_BENCHMARK } from "./mmlu-pro";
import { MMMU_PRO_VISION_BENCHMARK } from "./mmmu-pro-vision";
import { PROFBENCH_BENCHMARK } from "./profbench/benchmark";
import { PROFBENCH_JUDGE_BENCHMARK } from "./profbench/judge";
import { BROWSECOMP_BENCHMARK } from "./search/browsecomp/benchmark";
import { DSQA_BENCHMARK } from "./search/dsqa/benchmark";
import { HLE_BENCHMARK } from "./search/hle/benchmark";
import { WIDESEARCH_BENCHMARK } from "./search/widesearch/benchmark";
import { TAU_BENCH_AIRLINE_BENCHMARK } from "./tau-bench-airline/benchmark";
import { TAU3_BENCH_BANKING_BENCHMARK } from "./tau3-bench-banking/benchmark";
import { TOOLCALL_FORMATS_BENCHMARK } from "./toolcall-formats/benchmark";
import { TOOLCALL_SCHEMA_FUZZ_BENCHMARK } from "./toolcall-schema-fuzz/benchmark";
import type { Benchmark } from "./types";
import { VGI_BENCH_BENCHMARK } from "./vgi-bench/benchmark";
import { WIKI_RECONSTRUCT_BENCHMARK } from "./wiki-reconstruct/benchmark";

const BENCHMARKS: Record<string, Benchmark> = {
  [GPQA_BENCHMARK.id]: GPQA_BENCHMARK,
  [MMLU_PRO_BENCHMARK.id]: MMLU_PRO_BENCHMARK,
  [TAU_BENCH_AIRLINE_BENCHMARK.id]: TAU_BENCH_AIRLINE_BENCHMARK,
  [TAU3_BENCH_BANKING_BENCHMARK.id]: TAU3_BENCH_BANKING_BENCHMARK,
  [MMMU_PRO_VISION_BENCHMARK.id]: MMMU_PRO_VISION_BENCHMARK,
  [DRACO_BENCHMARK.id]: DRACO_BENCHMARK,
  [IFSTRUCT_BENCHMARK.id]: IFSTRUCT_BENCHMARK,
  [TOOLCALL_FORMATS_BENCHMARK.id]: TOOLCALL_FORMATS_BENCHMARK,
  [TOOLCALL_SCHEMA_FUZZ_BENCHMARK.id]: TOOLCALL_SCHEMA_FUZZ_BENCHMARK,
  [BROWSECOMP_BENCHMARK.id]: BROWSECOMP_BENCHMARK,
  [HLE_BENCHMARK.id]: HLE_BENCHMARK,
  [DSQA_BENCHMARK.id]: DSQA_BENCHMARK,
  [WIDESEARCH_BENCHMARK.id]: WIDESEARCH_BENCHMARK,
  [WIKI_RECONSTRUCT_BENCHMARK.id]: WIKI_RECONSTRUCT_BENCHMARK,
  [VGI_BENCH_BENCHMARK.id]: VGI_BENCH_BENCHMARK,
  [PROFBENCH_BENCHMARK.id]: PROFBENCH_BENCHMARK,
  [PROFBENCH_JUDGE_BENCHMARK.id]: PROFBENCH_JUDGE_BENCHMARK,
};

export function getBenchmark(id: string): Benchmark | undefined {
  return BENCHMARKS[id];
}

export function benchmarkIds(): readonly string[] {
  return Object.keys(BENCHMARKS);
}
