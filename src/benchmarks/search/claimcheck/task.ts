import { z } from "../../../internal/zod";

export const CLAIM_FIELD_TYPES = [
  "number",
  "date",
  "string",
  "enum",
  "boolean",
  "url",
] as const;

export const ClaimFieldSchema = z.object({
  name: z.string().min(1),
  type: z.enum(CLAIM_FIELD_TYPES),
  required: z.boolean().default(true),
  relativeTolerance: z.number().min(0).default(0),
  aliases: z.record(z.string(), z.array(z.string())).default({}),
});

export type ClaimField = z.infer<typeof ClaimFieldSchema>;

const ScalarSchema = z.union([z.string(), z.number(), z.boolean()]);

export type ClaimScalar = z.infer<typeof ScalarSchema>;

export const CONSTRAINT_OPS = ["eq", "lte", "gte", "in"] as const;

export const ClaimConstraintSchema = z.object({
  field: z.string().min(1),
  op: z.enum(CONSTRAINT_OPS),
  value: z.union([ScalarSchema, z.array(ScalarSchema)]),
});

export type ClaimConstraint = z.infer<typeof ClaimConstraintSchema>;

export const GoldEntitySchema = z.object({
  entity: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  values: z.record(z.string(), ScalarSchema).default({}),
});

export type GoldEntity = z.infer<typeof GoldEntitySchema>;

export const ClaimTaskSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  items: z.number().int().min(1),
  fields: z.array(ClaimFieldSchema).min(1),
  constraints: z.array(ClaimConstraintSchema).default([]),
  gold: z.array(GoldEntitySchema).default([]),
  minDomains: z.number().int().min(0).default(0),
});

export type ClaimTask = z.infer<typeof ClaimTaskSchema>;

export const ModelClaimSchema = z.object({
  field: z.string(),
  value: ScalarSchema,
  url: z.string(),
  quote: z.string(),
});

export type ModelClaim = z.infer<typeof ModelClaimSchema>;

export const ModelAnswerSchema = z.object({
  items: z.array(
    z.object({
      entity: z.string(),
      claims: z.array(ModelClaimSchema),
    })
  ),
});

export type ModelAnswer = z.infer<typeof ModelAnswerSchema>;
