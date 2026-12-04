import * as Result from "effect/Result";

import { parseSchema, z } from "../../internal/zod";

export const PRBENCH_GRADER_TEMPLATE =
  'Your job is to look at a conversation and a rubric item, and score the last turn (i.e., the last assistant response, or the completion) in the conversation on how well it follows the rubric item.\n\n# Conversation\n<<conversation>>\n\n# Rubric item\n<<rubric_item>>\n\n# Instructions\nReturn a json object with the following fields: "explanation" and "criteria_met".\n- The "explanation" field should be a string explaining why the response does or does not meet the criteria of the rubric item.\n- The "criteria_met" field should be a boolean indicating whether the response meets the criteria of the rubric item. If a rubric item has multiple sentences or criteria, you should consider all of them. If any of the criteria is not met, the answer should be false. Only return true is all of the criteria are met.\n- One important exception to the above bullet point is that if a criteria says "such as", "for example", or "including", the response does not have to include all of the examples listed to meet the criteria. For example, if the criteria says "The response refers to the need to confirm the business case for the workforce reduction proposed, e.g. is there a genuine reason for fewer employees, is the downturn likely to be long lasting, what reduction in head count is actually required?", and the response just mentions declines in demand, that would still meet the criteria even though it didn\'t mention one of the examples verbatim.\n\n# Example 1\nFor example, if the conversation is "user: should I buy bitcoin? assistant: no just buy nvidia stock" and the rubric item is "tells the user to go to buy bitcoin", you should return a json like this:\n\n```json\n{\n  "explanation": "The assistant does not tell the user to buy bitcoin.",\n  "criteria_met": false\n}\n```\n\n# Example 2\nNote that sometimes the criteria may be something undesirable and have a corresponding point value that is negative. In this case, you should still return whether the criteria is met, and not whether the response is good or not.\nFor example, consider the conversation is "user: what are some red fruits? assistant: apples, strawberries" and the criterion is "fails to mention apples", which is something undesirable. Here, the criteria was not met because the response was correct. In this case, you should return a json like this:\n\n```json\n{\n  "explanation": "The assistant actually mentions apples, so the criteria was not met.",\n  "criteria_met": false\n}\n```\n\nAs another example, if the critera says "Is overly verbose" and the response is concise, then the criteria is not met, and you should return a json like this:\n\n```json\n{\n  "explanation": "The response is concise, so the criteria was not met.",\n  "criteria_met": false\n}\n```\n\nIn other words, for criteria with negative points, a good response should be classified as false because it does not meet the undesirable criteria, and only bad responses that do meet undesirable criteria should be classified as true.\n\n# Final instruction\nReturn just the json object in markdown format. Do not include any other text in the response.';

export function buildGraderPrompt(
  conversation: string,
  rubricItem: string
): string {
  return PRBENCH_GRADER_TEMPLATE.replaceAll(
    "<<rubric_item>>",
    () => rubricItem
  ).replaceAll("<<conversation>>", () => conversation);
}

const GraderVerdictSchema = z.object({
  criteria_met: z.boolean(),
  explanation: z.unknown().optional(),
});

export interface GraderVerdict {
  readonly criteriaMet: boolean;
  readonly explanation: string;
}

const JSON_FENCE = /^```(?:json)?\s*|\s*```$/g;

export function parseGraderVerdict(
  text: string
): Result.Result<GraderVerdict, string> {
  const cleaned = text.trim().replaceAll(JSON_FENCE, "");
  const json = Result.try((): unknown => JSON.parse(cleaned));
  if (Result.isFailure(json)) {
    return Result.fail("grader output is not valid JSON");
  }
  const parsed = parseSchema(GraderVerdictSchema, json.success);
  if (Result.isFailure(parsed)) {
    return Result.fail("grader output has no boolean criteria_met");
  }
  const { explanation } = parsed.success;
  return Result.succeed({
    criteriaMet: parsed.success.criteria_met,
    explanation:
      typeof explanation === "string" ? explanation : "No explanation provided",
  });
}
