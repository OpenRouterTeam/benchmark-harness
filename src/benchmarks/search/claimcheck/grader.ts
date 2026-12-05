import * as Result from "effect/Result";

import { isRecord } from "../../../internal/guards";
import { parseSchema } from "../../../internal/zod";
import type {
  ClaimConstraint,
  ClaimField,
  ClaimScalar,
  ClaimTask,
  GoldEntity,
  ModelAnswer,
  ModelClaim,
} from "./task";
import { ModelAnswerSchema } from "./task";

export const DEFAULT_MAX_QUOTE_CHARS = 400;

export const CLAIM_FAILURES = [
  "unknown_field",
  "duplicate_field",
  "value_type",
  "url_not_fetched",
  "quote_too_long",
  "quote_not_in_page",
  "value_not_in_quote",
  "entity_not_in_quote",
  "contradicts_gold",
] as const;

export type ClaimFailure = (typeof CLAIM_FAILURES)[number];

export interface FetchedPage {
  readonly url: string;
  readonly title: string;
  readonly content: string;
}

export interface ClaimCheck {
  readonly entity: string;
  readonly field: string;
  readonly url: string;
  readonly supported: boolean;
  readonly failure: ClaimFailure | null;
}

export interface ClaimGrade {
  readonly kind: "claimcheck_grade";
  readonly parsed: boolean;
  readonly claims: readonly ClaimCheck[];
  readonly itemsGraded: number;
  readonly itemsMeetingConstraints: number;
  readonly supportedClaims: number;
  readonly countedClaims: number;
  readonly requiredFound: number;
  readonly requiredTotal: number;
  readonly distinctDomains: number;
  readonly domainFloorMet: boolean;
  readonly precision: number;
  readonly recall: number;
  readonly score: number;
}

export function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .replaceAll(/[\u2018\u2019\u201B\u2032]/gu, "'")
    .replaceAll(/[\u201C\u201D\u201F\u2033]/gu, '"')
    .replaceAll(/[\u2010-\u2015\u2212]/gu, "-")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

export function normalizeUrl(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./u, "");
    const path = parsed.pathname.replace(/\/+$/u, "");
    return `${host}${path}${parsed.search}`;
  } catch {
    return null;
  }
}

export function urlHost(url: string): string | null {
  try {
    return new URL(url.trim()).hostname.toLowerCase().replace(/^www\./u, "");
  } catch {
    return null;
  }
}

function stringField(
  item: Readonly<Record<string, unknown>>,
  key: string
): string | undefined {
  const value = item[key];
  return typeof value === "string" ? value : undefined;
}

export function fetchedPagesFromItems(
  items: readonly Readonly<Record<string, unknown>>[]
): readonly FetchedPage[] {
  const pages: FetchedPage[] = [];
  for (const item of items) {
    if (!isRecord(item) || item["type"] !== "openrouter:web_fetch") {
      continue;
    }
    const url = stringField(item, "url");
    const content = stringField(item, "content");
    if (url === undefined || content === undefined || content === "") {
      continue;
    }
    pages.push({ url, content, title: stringField(item, "title") ?? "" });
  }
  return pages;
}

const NUMBER_PATTERN = /-?\d[\d,]*(?:\.\d+)?|-?\.\d+/gu;

export function numbersIn(text: string): readonly number[] {
  return [...text.matchAll(NUMBER_PATTERN)]
    .map((match) => Number(match[0].replaceAll(",", "")))
    .filter((value) => Number.isFinite(value));
}

function toNumber(value: ClaimScalar): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const [first] = numbersIn(value);
    return first ?? null;
  }
  return null;
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;

function isoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function monthIndex(name: string): number {
  const lowered = name.toLowerCase();
  return MONTHS.findIndex((month) => month.startsWith(lowered.slice(0, 3))) + 1;
}

export function datesIn(text: string): readonly string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/(\d{4})-(\d{1,2})-(\d{1,2})/gu)) {
    found.push(isoDate(Number(m[1]), Number(m[2]), Number(m[3])));
  }
  for (const m of text.matchAll(
    /([A-Za-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})/gu
  )) {
    const month = monthIndex(m[1] ?? "");
    if (month > 0) {
      found.push(isoDate(Number(m[3]), month, Number(m[2])));
    }
  }
  for (const m of text.matchAll(
    /(\d{1,2})(?:st|nd|rd|th)? ([A-Za-z]{3,9})\.?,? (\d{4})/gu
  )) {
    const month = monthIndex(m[2] ?? "");
    if (month > 0) {
      found.push(isoDate(Number(m[3]), month, Number(m[1])));
    }
  }
  return found;
}

function toDate(value: ClaimScalar): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const [first] = datesIn(value);
  return first ?? null;
}

function surfaceForms(field: ClaimField, value: string): readonly string[] {
  const key = normalizeText(value);
  const aliasEntry = Object.entries(field.aliases).find(
    ([canonical, aliases]) =>
      normalizeText(canonical) === key ||
      aliases.some((alias) => normalizeText(alias) === key)
  );
  const forms =
    aliasEntry === undefined ? [value] : [aliasEntry[0], ...aliasEntry[1]];
  return forms.map(normalizeText).filter((form) => form !== "");
}

function containsTerm(haystack: string, needle: string): boolean {
  const escaped = needle.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`,
    "u"
  ).test(haystack);
}

function canonicalValue(field: ClaimField, value: ClaimScalar): string | null {
  switch (field.type) {
    case "number": {
      const n = toNumber(value);
      return n === null ? null : String(n);
    }
    case "date": {
      return toDate(value);
    }
    case "boolean": {
      if (typeof value === "boolean") {
        return String(value);
      }
      const lowered = typeof value === "string" ? normalizeText(value) : "";
      return lowered === "true" || lowered === "false" ? lowered : null;
    }
    case "url": {
      return typeof value === "string" ? normalizeUrl(value) : null;
    }
    case "string":
    case "enum": {
      if (typeof value !== "string" || normalizeText(value) === "") {
        return null;
      }
      const [first] = surfaceForms(field, value);
      return first ?? null;
    }
    default: {
      field.type satisfies never;
      return null;
    }
  }
}

function valueInQuote(
  field: ClaimField,
  value: ClaimScalar,
  quote: string
): boolean {
  switch (field.type) {
    case "number": {
      const n = toNumber(value);
      if (n === null) {
        return false;
      }
      const tolerance = Math.abs(n) * field.relativeTolerance;
      return numbersIn(quote).some((q) => Math.abs(q - n) <= tolerance);
    }
    case "date": {
      const d = toDate(value);
      return d !== null && datesIn(quote).includes(d);
    }
    case "boolean": {
      const forms = field.aliases[String(canonicalValue(field, value))] ?? [];
      const normalized = normalizeText(quote);
      return forms.some((form) =>
        containsTerm(normalized, normalizeText(form))
      );
    }
    case "url": {
      const target = typeof value === "string" ? normalizeUrl(value) : null;
      return (
        target !== null &&
        quote
          .split(/\s+/u)
          .some(
            (token) => normalizeUrl(token.replace(/[),.;]+$/u, "")) === target
          )
      );
    }
    case "string":
    case "enum": {
      if (typeof value !== "string") {
        return false;
      }
      const normalized = normalizeText(quote);
      return surfaceForms(field, value).some((form) =>
        containsTerm(normalized, form)
      );
    }
    default: {
      field.type satisfies never;
      return false;
    }
  }
}

function goldFor(task: ClaimTask, entity: string): GoldEntity | undefined {
  const key = normalizeText(entity);
  return task.gold.find(
    (gold) =>
      normalizeText(gold.entity) === key ||
      gold.aliases.some((alias) => normalizeText(alias) === key)
  );
}

function entityForms(task: ClaimTask, entity: string): readonly string[] {
  const gold = goldFor(task, entity);
  const names =
    gold === undefined ? [entity] : [gold.entity, ...gold.aliases, entity];
  return names.map(normalizeText).filter((name) => name !== "");
}

function checkClaim(
  task: ClaimTask,
  entity: string,
  claim: ModelClaim,
  pages: ReadonlyMap<string, readonly FetchedPage[]>,
  maxQuoteChars: number
): ClaimFailure | null {
  const field = task.fields.find((f) => f.name === claim.field);
  if (field === undefined) {
    return "unknown_field";
  }
  const canonical = canonicalValue(field, claim.value);
  if (canonical === null) {
    return "value_type";
  }
  const key = normalizeUrl(claim.url);
  const candidates = key === null ? [] : (pages.get(key) ?? []);
  if (candidates.length === 0) {
    return "url_not_fetched";
  }
  if (claim.quote.length > maxQuoteChars) {
    return "quote_too_long";
  }
  const quote = normalizeText(claim.quote);
  const page = candidates.find(
    (candidate) =>
      quote !== "" && normalizeText(candidate.content).includes(quote)
  );
  if (page === undefined) {
    return "quote_not_in_page";
  }
  if (!valueInQuote(field, claim.value, claim.quote)) {
    return "value_not_in_quote";
  }
  const title = normalizeText(page.title);
  const forms = entityForms(task, entity);
  if (
    !forms.some(
      (form) => containsTerm(quote, form) || containsTerm(title, form)
    )
  ) {
    return "entity_not_in_quote";
  }
  const goldValue = goldFor(task, entity)?.values[field.name];
  if (
    goldValue !== undefined &&
    canonicalValue(field, goldValue) !== canonical
  ) {
    return "contradicts_gold";
  }
  return null;
}

function satisfies(
  task: ClaimTask,
  constraint: ClaimConstraint,
  value: ClaimScalar | undefined
): boolean {
  const field = task.fields.find((f) => f.name === constraint.field);
  if (field === undefined || value === undefined) {
    return false;
  }
  const allowed = Array.isArray(constraint.value)
    ? constraint.value
    : [constraint.value];
  if (constraint.op === "lte" || constraint.op === "gte") {
    const actual = toNumber(value);
    const bound = allowed[0] === undefined ? null : toNumber(allowed[0]);
    if (actual === null || bound === null) {
      return false;
    }
    return constraint.op === "lte" ? actual <= bound : actual >= bound;
  }
  const actual = canonicalValue(field, value);
  return allowed.some(
    (candidate) => canonicalValue(field, candidate) === actual
  );
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

export function parseModelAnswer(text: string): ModelAnswer | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(text);
  const candidate =
    fenced?.[1] ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    const parsed = parseSchema(ModelAnswerSchema, JSON.parse(candidate));
    return Result.isSuccess(parsed) ? parsed.success : null;
  } catch {
    return null;
  }
}

export function gradeClaims({
  task,
  answerText,
  pages,
  maxQuoteChars = DEFAULT_MAX_QUOTE_CHARS,
}: {
  readonly task: ClaimTask;
  readonly answerText: string;
  readonly pages: readonly FetchedPage[];
  readonly maxQuoteChars?: number;
}): ClaimGrade {
  const required = task.fields.filter((field) => field.required);
  const requiredTotal = task.items * required.length;
  const answer = parseModelAnswer(answerText);
  const byUrl = new Map<string, FetchedPage[]>();
  for (const page of pages) {
    const key = normalizeUrl(page.url);
    if (key !== null) {
      byUrl.set(key, [...(byUrl.get(key) ?? []), page]);
    }
  }
  const claims: ClaimCheck[] = [];
  const domains = new Set<string>();
  let requiredFound = 0;
  let itemsMeetingConstraints = 0;
  const items = answer?.items.slice(0, task.items) ?? [];
  for (const item of items) {
    const seen = new Set<string>();
    const supportedValues = new Map<string, ClaimScalar>();
    const itemChecks: ClaimCheck[] = [];
    for (const claim of item.claims) {
      const duplicate = seen.has(claim.field);
      seen.add(claim.field);
      const failure = duplicate
        ? "duplicate_field"
        : checkClaim(task, item.entity, claim, byUrl, maxQuoteChars);
      if (failure === null) {
        supportedValues.set(claim.field, claim.value);
      }
      itemChecks.push({
        entity: item.entity,
        field: claim.field,
        url: claim.url,
        supported: failure === null,
        failure,
      });
    }
    const meetsConstraints = task.constraints.every((constraint) =>
      satisfies(task, constraint, supportedValues.get(constraint.field))
    );
    if (meetsConstraints) {
      itemsMeetingConstraints += 1;
      requiredFound += required.filter((f) =>
        supportedValues.has(f.name)
      ).length;
      for (const check of itemChecks) {
        const host = check.supported ? urlHost(check.url) : null;
        if (host !== null) {
          domains.add(host);
        }
      }
    }
    claims.push(...itemChecks);
  }
  const counted = claims.filter(
    (check) =>
      check.failure !== "unknown_field" && check.failure !== "duplicate_field"
  );
  const supportedClaims = counted.filter((check) => check.supported).length;
  const precision = ratio(supportedClaims, counted.length);
  const recall = ratio(requiredFound, requiredTotal);
  const domainFloorMet = domains.size >= task.minDomains;
  return {
    kind: "claimcheck_grade",
    parsed: answer !== null,
    claims,
    itemsGraded: items.length,
    itemsMeetingConstraints,
    supportedClaims,
    countedClaims: counted.length,
    requiredFound,
    requiredTotal,
    distinctDomains: domains.size,
    domainFloorMet,
    precision,
    recall,
    score: domainFloorMet ? precision * recall : 0,
  };
}
