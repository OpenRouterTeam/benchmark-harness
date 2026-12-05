import { readFile } from "node:fs/promises";

import type { Effect } from "effect/Effect";
import {
  all,
  cached,
  fail,
  flatMap,
  gen,
  map,
  mapError,
  retry,
  succeed,
  tryPromise,
} from "effect/Effect";
import type { HttpClient } from "effect/http";
import { HttpClient as HttpClientTag } from "effect/http";
import type { Layer } from "effect/Layer";
import { effect, provide } from "effect/Layer";
import { getOrElse } from "effect/Option";
import * as Result from "effect/Result";
import { fromArray, unwrap } from "effect/Stream";

import { hfFetchRetrySchedule } from "../../datasets/huggingface";
import type { Sample } from "../../harness/core";
import { DatasetError } from "../../harness/core";
import type { Dataset } from "../../harness/dataset";
import { Dataset as DatasetTag } from "../../harness/dataset";
import { optionalEnv } from "../../internal/env-config";
import { fetchHttpClientLayer } from "../../internal/http-client";
import { parseSchema, z } from "../../internal/zod";
import type { RetryConfig } from "../../runtime/retry";

export const WIKI_RECONSTRUCT_SUBJECTS_ENV = "WIKI_RECONSTRUCT_SUBJECTS_FILE";

export const WIKIPEDIA_API_URL = "https://en.wikipedia.org/w/api.php";

const WIKIPEDIA_USER_AGENT =
  "benchmark-harness/wiki-reconstruct (https://github.com/OpenRouterTeam/benchmark-harness)";

const REFERENCE_FETCH_CONCURRENCY = 2;

export const SUBJECT_CATEGORIES = [
  "person",
  "event",
  "concept",
  "period",
  "place",
  "organization",
  "work",
  "other",
] as const;

export const WikiSubjectSchema = z.object({
  title: z.string().min(1),
  category: z.enum(SUBJECT_CATEGORIES),
});

export type WikiSubject = z.infer<typeof WikiSubjectSchema>;

const WikiSubjectsSchema = z.array(WikiSubjectSchema).min(1);

const ParseResponseSchema = z.object({
  parse: z.object({
    title: z.string(),
    revid: z.number().int(),
    text: z.string(),
  }),
});

export const WikiTargetSchema = z.object({
  title: z.string(),
  revisionId: z.number().int(),
  html: z.string(),
  styledHtml: z.string().optional(),
  cssHash: z.string().optional(),
});

export type WikiTarget = z.infer<typeof WikiTargetSchema>;

export function parseSubjects(
  text: string
): Result.Result<readonly WikiSubject[], string> {
  const json = Result.try((): unknown => JSON.parse(text));
  if (Result.isFailure(json)) {
    return Result.fail("wiki subjects file is not valid JSON");
  }
  const parsed = parseSchema(WikiSubjectsSchema, json.success);
  if (Result.isFailure(parsed)) {
    return Result.fail(
      `wiki subjects file failed validation: ${parsed.failure.message}`
    );
  }
  const titles = parsed.success.map((subject) => subject.title);
  return new Set(titles).size === titles.length
    ? Result.succeed(parsed.success)
    : Result.fail("wiki subjects file contains duplicate titles");
}

export function subjectSampleId(title: string): string {
  return title.trim().replaceAll(/\s+/gu, "_");
}

export function wikiReconstructPrompt(subject: WikiSubject): string {
  return [
    `Subject: ${subject.title}`,
    `Subject type: ${subject.category}`,
    "",
    "Write the complete English Wikipedia article for this subject as a single self-contained HTML document.",
  ].join("\n");
}

export function parseReferencePage(
  json: unknown
): Result.Result<WikiTarget, string> {
  const parsed = parseSchema(ParseResponseSchema, json);
  if (Result.isFailure(parsed)) {
    return Result.fail(
      `Wikipedia parse response failed validation: ${parsed.failure.message}`
    );
  }
  return Result.succeed({
    title: parsed.success.parse.title,
    revisionId: parsed.success.parse.revid,
    html: parsed.success.parse.text,
  });
}

export function referencePageUrl(title: string): string {
  const params = new URLSearchParams({
    action: "parse",
    page: title,
    prop: "text|revid",
    redirects: "1",
    format: "json",
    formatversion: "2",
    disableeditsection: "1",
    disabletoc: "1",
  });
  return `${WIKIPEDIA_API_URL}?${params.toString()}`;
}

export const WIKIPEDIA_ORIGIN = "https://en.wikipedia.org";

export function styledPageUrl(revisionId: number): string {
  return `${WIKIPEDIA_ORIGIN}/w/index.php?oldid=${revisionId}&useskin=vector-2022`;
}

const STYLESHEET_LINK = /<link\b[^>]*rel="stylesheet"[^>]*>/giu;

export function stylesheetHrefs(html: string): readonly string[] {
  return [...html.matchAll(STYLESHEET_LINK)].flatMap((match) => {
    const href = /href="([^"]+)"/u.exec(match[0])?.[1];
    return href === undefined
      ? []
      : [new URL(href.replaceAll("&amp;", "&"), WIKIPEDIA_ORIGIN).toString()];
  });
}

export function inlineStylesheets(
  html: string,
  sheets: readonly string[]
): string {
  const css = sheets.map((sheet) => `<style>${sheet}</style>`).join("");
  return html
    .replaceAll(/<script\b[\s\S]*?<\/script>/giu, "")
    .replaceAll(STYLESHEET_LINK, "")
    .replace(/<\/head>/iu, `${css}</head>`);
}

export function cssHash(sheets: readonly string[]): string {
  return new Bun.CryptoHasher("sha256").update(sheets.join("\n")).digest("hex");
}

export function subjectToSample(
  subject: WikiSubject,
  target: WikiTarget
): Sample {
  return {
    id: subjectSampleId(subject.title),
    input: wikiReconstructPrompt(subject),
    target: { text: JSON.stringify(target) },
    metadata: {
      subject_title: subject.title,
      subject_category: subject.category,
      reference_revision_id: target.revisionId,
      reference_css_hash: target.cssHash ?? null,
    },
  };
}

function fetchText(
  client: HttpClient.HttpClient,
  url: string,
  retryConfig?: RetryConfig
): Effect<string, DatasetError> {
  return client
    .get(url, { headers: { "User-Agent": WIKIPEDIA_USER_AGENT } })
    .pipe(
      flatMap((response) => response.text),
      retry(hfFetchRetrySchedule(retryConfig)),
      mapError(
        (cause) =>
          new DatasetError({
            message: `Wikipedia fetch failed for ${url}: ${String(cause)}`,
          })
      )
    );
}

function fetchStyled(
  client: HttpClient.HttpClient,
  target: WikiTarget,
  retryConfig?: RetryConfig
): Effect<WikiTarget, DatasetError> {
  return gen(function* () {
    const page = yield* fetchText(
      client,
      styledPageUrl(target.revisionId),
      retryConfig
    );
    const sheets = yield* all(
      stylesheetHrefs(page).map((href) => fetchText(client, href, retryConfig))
    );
    return {
      ...target,
      styledHtml: inlineStylesheets(page, sheets),
      cssHash: cssHash(sheets),
    };
  });
}

function fetchReference(
  client: HttpClient.HttpClient,
  subject: WikiSubject,
  retryConfig?: RetryConfig
): Effect<WikiTarget, DatasetError> {
  return fetchParsed(client, subject, retryConfig).pipe(
    flatMap((target) => fetchStyled(client, target, retryConfig))
  );
}

function fetchParsed(
  client: HttpClient.HttpClient,
  subject: WikiSubject,
  retryConfig?: RetryConfig
): Effect<WikiTarget, DatasetError> {
  return client
    .get(referencePageUrl(subject.title), {
      headers: { "User-Agent": WIKIPEDIA_USER_AGENT },
    })
    .pipe(
      flatMap((response) => response.json),
      retry(hfFetchRetrySchedule(retryConfig)),
      mapError(
        (cause) =>
          new DatasetError({
            message: `Wikipedia fetch failed for ${subject.title}: ${String(cause)}`,
          })
      ),
      flatMap((json) => {
        const parsed = parseReferencePage(json);
        return Result.isFailure(parsed)
          ? fail(
              new DatasetError({
                message: `${subject.title}: ${parsed.failure}`,
              })
            )
          : succeed(parsed.success);
      })
    );
}

function loadSubjects(): Effect<readonly WikiSubject[], DatasetError> {
  return gen(function* () {
    const path = getOrElse(
      yield* optionalEnv(WIKI_RECONSTRUCT_SUBJECTS_ENV).pipe(
        mapError(
          (cause) =>
            new DatasetError({
              message: `${WIKI_RECONSTRUCT_SUBJECTS_ENV}: ${String(cause)}`,
            })
        )
      ),
      () => ""
    );
    if (path === "") {
      return yield* fail(
        new DatasetError({
          message: `${WIKI_RECONSTRUCT_SUBJECTS_ENV} must point to a JSON subjects file`,
        })
      );
    }
    const text = yield* tryPromise({
      try: () => readFile(path, "utf8"),
      catch: (cause) =>
        new DatasetError({
          message: `wiki subjects file read failed: ${String(cause)}`,
        }),
    });
    const parsed = parseSubjects(text);
    return Result.isFailure(parsed)
      ? yield* fail(new DatasetError({ message: parsed.failure }))
      : parsed.success;
  });
}

export function makeWikiReconstructDatasetLayer(
  retryConfig?: RetryConfig
): Layer<Dataset> {
  return effect(
    DatasetTag,
    gen(function* () {
      const client = yield* HttpClientTag.HttpClient;
      const subjects = yield* cached(loadSubjects());
      return DatasetTag.of({
        size: subjects.pipe(map((rows) => rows.length)),
        stream: (opts) =>
          unwrap(
            subjects.pipe(
              flatMap((rows) =>
                all(
                  rows
                    .slice(opts?.start ?? 0, opts?.end ?? rows.length)
                    .map((subject) =>
                      fetchReference(client, subject, retryConfig).pipe(
                        map((target) => subjectToSample(subject, target))
                      )
                    ),
                  { concurrency: REFERENCE_FETCH_CONCURRENCY }
                ).pipe(map((samples) => fromArray(samples)))
              )
            )
          ),
      });
    })
  ).pipe(provide(fetchHttpClientLayer));
}
