export const NEEDLE_DEPTHS = [0.01, 0.5, 0.99] as const;

export const DEFAULT_TOKENS_PER_RECORD = 45;
export const DEFAULT_MIN_TOKENS = 32_768;
export const DEFAULT_FILL_FRACTION = 0.9;

const CITIES = [
  "Oslo",
  "Osaka",
  "Quito",
  "Perth",
  "Baku",
  "Riga",
  "Lima",
  "Bern",
  "Cork",
  "Hilo",
  "Tunis",
  "Ghent",
] as const;
const SENSORS = [
  "barometer",
  "hygrometer",
  "anemometer",
  "pyranometer",
  "thermistor",
  "pluviometer",
  "lidar",
  "sonar",
] as const;
const STATUSES = [
  "nominal",
  "calibrating",
  "standby",
  "buffered",
  "verified",
  "archived",
] as const;
const CODE_WORDS = [
  "COBALT",
  "VELVET",
  "QUARTZ",
  "EMBER",
  "TUNDRA",
  "SAFFRON",
  "GRANITE",
  "MAGPIE",
  "ORCHID",
  "PEWTER",
  "JUNIPER",
  "FALCON",
] as const;
const SECTORS = ["alpha", "beta", "gamma"] as const;

export interface Haystack {
  readonly prompt: string;
  readonly codes: readonly string[];
  readonly records: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d_2b_79_f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function int(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

export function ladderTargets(
  contextLength: number,
  opts: { readonly minTokens?: number; readonly fillFraction?: number } = {}
): readonly number[] {
  const cap = Math.floor(
    contextLength * (opts.fillFraction ?? DEFAULT_FILL_FRACTION)
  );
  const targets: number[] = [];
  for (
    let tokens = opts.minTokens ?? DEFAULT_MIN_TOKENS;
    tokens < cap;
    tokens *= 2
  ) {
    targets.push(tokens);
  }
  targets.push(cap);
  return targets;
}

export function buildHaystack(opts: {
  readonly targetTokens: number;
  readonly tokensPerRecord: number;
  readonly seed: number;
}): Haystack {
  const rng = mulberry32(opts.seed);
  const records = Math.max(
    NEEDLE_DEPTHS.length * 2,
    Math.floor(opts.targetTokens / opts.tokensPerRecord)
  );
  const codes: string[] = [];
  while (codes.length < SECTORS.length) {
    const code = `${pick(rng, CODE_WORDS)}-${int(rng, 1000, 9999)}`;
    if (!codes.includes(code)) {
      codes.push(code);
    }
  }
  const needleAt = new Map(
    NEEDLE_DEPTHS.map((depth, i) => [
      Math.min(records - 1, Math.floor(records * depth)),
      i,
    ])
  );
  const lines = ["=== ARCHIVE START ==="];
  for (let i = 0; i < records; i++) {
    const needle = needleAt.get(i);
    if (needle !== undefined) {
      lines.push(
        `RECORD-SPECIAL-${SECTORS[needle]!.toUpperCase()}: The archived CODE for sector ${SECTORS[needle]} is ${codes[needle]}.`
      );
    }
    const checksum = int(rng, 0, 0xff_ff_ff_ff).toString(16).padStart(8, "0");
    lines.push(
      `[${String(i).padStart(6, "0")}] station=${pick(rng, CITIES)}-${String(int(rng, 10, 999)).padStart(3, "0")} sensor=${pick(rng, SENSORS)} reading=${int(rng, 100, 9999)}.${String(int(rng, 0, 99)).padStart(2, "0")} status=${pick(rng, STATUSES)} checksum=${checksum} note=routine telemetry sample logged without anomaly`
    );
  }
  lines.push(
    "=== ARCHIVE END ===",
    'Extract the exact CODE for sectors alpha, beta, and gamma from the archive above. Reply ONLY with JSON: {"alpha": "...", "beta": "...", "gamma": "..."}'
  );
  return { prompt: lines.join("\n"), codes, records };
}
