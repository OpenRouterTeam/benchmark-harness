import { TaggedError } from "effect/Data";
import type { Effect } from "effect/Effect";
import { fail, forEach, gen, succeed } from "effect/Effect";
import type { HttpClient, HttpClientError } from "effect/http";
import * as Result from "effect/Result";
import type { Semaphore } from "effect/Semaphore";

import type { CachedFileError } from "../../datasets/cached-file";
import {
  fetchCachedTextFile,
  jsonTextValidator,
} from "../../datasets/cached-file";
import { parseSchema, z } from "../../internal/zod";
import {
  BANKING_SOURCE_BASE_URL,
  BANKING_SOURCE_REVISION,
} from "./environment";

export interface BankingDocument {
  readonly id: string;
  readonly title: string;
  readonly content: string;
}

interface DocumentListingEntry {
  readonly name: string;
}

const BankingDocumentSchema: z.ZodType<BankingDocument> = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
});

const DocumentListingEntrySchema: z.ZodType<DocumentListingEntry> = z.object({
  name: z.string(),
});

const DocumentListingSchema = z.array(DocumentListingEntrySchema);

const BANKING_DOCUMENTS_CACHE = new Map<string, BankingDocument>();

let isFullCorpusCached = false;

const DOCUMENT_BASE_URL = `${BANKING_SOURCE_BASE_URL}/documents`;

const DOCUMENT_LISTING_URL = `https://api.github.com/repos/sierra-research/tau2-bench/contents/data/tau2/domains/banking_knowledge/documents?ref=${BANKING_SOURCE_REVISION}`;

class DocumentFetchError extends TaggedError("DocumentFetchError")<{
  readonly message: string;
}> {}

export function ensureBankingDocuments(
  docIds: readonly string[],
  fetchLock: Semaphore
): Effect<
  void,
  DocumentFetchError | CachedFileError | HttpClientError.HttpClientError,
  HttpClient.HttpClient
> {
  if (docIds.every((id) => BANKING_DOCUMENTS_CACHE.has(id))) {
    return succeed(undefined);
  }
  return fetchLock.withPermits(1)(
    gen(function* () {
      const missingIds = docIds.filter(
        (id) => !BANKING_DOCUMENTS_CACHE.has(id)
      );
      const fetchedDocuments = yield* forEach(
        missingIds,
        (id) => fetchBankingDocument(id),
        { concurrency: 16 }
      );
      for (const document of fetchedDocuments) {
        BANKING_DOCUMENTS_CACHE.set(document.id, document);
      }
    })
  );
}

export function ensureAllBankingDocuments(
  fetchLock: Semaphore
): Effect<
  void,
  DocumentFetchError | CachedFileError | HttpClientError.HttpClientError,
  HttpClient.HttpClient
> {
  if (isFullCorpusCached) {
    return succeed(undefined);
  }
  return fetchLock.withPermits(1)(
    gen(function* () {
      if (isFullCorpusCached) {
        return;
      }
      const listingText = yield* fetchCachedTextFile({
        url: DOCUMENT_LISTING_URL,
        validate: jsonTextValidator("array"),
      });
      const listingJson: unknown = JSON.parse(listingText);
      const listingResult = parseSchema(DocumentListingSchema, listingJson);
      if (Result.isFailure(listingResult)) {
        return yield* fail(
          new DocumentFetchError({
            message: `Invalid banking document listing: ${listingResult.failure.message}`,
          })
        );
      }
      const missingEntries = listingResult.success.filter((entry) => {
        const id = entry.name.replace(/\.json$/u, "");
        return entry.name.endsWith(".json") && !BANKING_DOCUMENTS_CACHE.has(id);
      });
      const fetchedDocuments = yield* forEach(
        missingEntries,
        (entry) => {
          const id = entry.name.replace(/\.json$/u, "");
          return fetchBankingDocument(id);
        },
        { concurrency: 16 }
      );
      for (const document of fetchedDocuments) {
        BANKING_DOCUMENTS_CACHE.set(document.id, document);
      }
      const orderedDocuments: BankingDocument[] = [];
      for (const entry of listingResult.success) {
        if (!entry.name.endsWith(".json")) {
          continue;
        }
        const id = entry.name.replace(/\.json$/u, "");
        const document = BANKING_DOCUMENTS_CACHE.get(id);
        if (document === undefined) {
          return yield* fail(
            new DocumentFetchError({
              message: `Banking document listing entry ${entry.name} did not load`,
            })
          );
        }
        orderedDocuments.push(document);
      }
      BANKING_DOCUMENTS_CACHE.clear();
      for (const document of orderedDocuments) {
        BANKING_DOCUMENTS_CACHE.set(document.id, document);
      }
      isFullCorpusCached = true;
    })
  );
}

export function getBankingDocument(idOrTitle: string): BankingDocument {
  const byId = BANKING_DOCUMENTS_CACHE.get(idOrTitle);
  if (byId) {
    return byId;
  }
  for (const doc of BANKING_DOCUMENTS_CACHE.values()) {
    if (doc.title === idOrTitle) {
      return doc;
    }
  }
  throw new Error(
    `Banking document not found: ${idOrTitle} (not in cache by id or title)`
  );
}

export function getAllBankingDocuments(): readonly BankingDocument[] {
  return [...BANKING_DOCUMENTS_CACHE.values()];
}

export function seedBankingDocumentsCache(
  docs: readonly BankingDocument[]
): void {
  BANKING_DOCUMENTS_CACHE.clear();
  isFullCorpusCached = false;
  for (const doc of docs) {
    BANKING_DOCUMENTS_CACHE.set(doc.id, doc);
  }
}

function bankingDocumentUrl(id: string): string {
  return `${DOCUMENT_BASE_URL}/${encodeURIComponent(id)}.json`;
}

function fetchBankingDocument(
  id: string
): Effect<
  BankingDocument,
  DocumentFetchError | CachedFileError | HttpClientError.HttpClientError,
  HttpClient.HttpClient
> {
  return gen(function* () {
    const text = yield* fetchCachedTextFile({
      url: bankingDocumentUrl(id),
      validate: jsonTextValidator("object"),
    });
    const json: unknown = JSON.parse(text);
    const parseResult = parseSchema(BankingDocumentSchema, json);
    if (Result.isFailure(parseResult)) {
      return yield* fail(
        new DocumentFetchError({
          message: `Invalid document schema for ${id}: ${parseResult.failure.message}`,
        })
      );
    }
    return parseResult.success;
  });
}
