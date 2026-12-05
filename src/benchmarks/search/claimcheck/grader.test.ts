import { describe, expect, it } from "bun:test";

import { datesIn, fetchedPagesFromItems, gradeClaims } from "./grader";
import { ClaimTaskSchema } from "./task";

const task = ClaimTaskSchema.parse({
  id: "bottle",
  question: "Find a glass baby bottle under $20.",
  items: 1,
  fields: [
    { name: "price_usd", type: "number" },
    {
      name: "material",
      type: "enum",
      aliases: { glass: ["borosilicate glass"] },
    },
  ],
  constraints: [{ field: "price_usd", op: "lte", value: 20 }],
});

const page = {
  type: "openrouter:web_fetch",
  status: "completed",
  url: "https://shop.example/bottle",
  title: "Acme Glass Bottle",
  content:
    "The Acme Glass Bottle is made of borosilicate glass.\nThe Acme Glass Bottle costs $14.99 today.",
};

function answer(claims: readonly Record<string, unknown>[]): string {
  return JSON.stringify({ items: [{ entity: "Acme Glass Bottle", claims }] });
}

const priceClaim = {
  field: "price_usd",
  value: 14.99,
  url: "https://www.shop.example/bottle/",
  quote: "The Acme Glass Bottle costs $14.99",
};
const materialClaim = {
  field: "material",
  value: "glass",
  url: "https://shop.example/bottle",
  quote: "made of borosilicate   glass",
};

describe("gradeClaims", () => {
  const pages = fetchedPagesFromItems([page]);

  it("scores 1 when every required field is quoted from a fetched page", () => {
    const grade = gradeClaims({
      task,
      answerText: answer([priceClaim, materialClaim]),
      pages,
    });
    expect(grade.score).toBe(1);
    expect(grade.claims.every((c) => c.failure === null)).toBe(true);
  });

  it("rejects a quote that is not on the page", () => {
    const grade = gradeClaims({
      task,
      answerText: answer([{ ...priceClaim, quote: "costs $14.99 on sale" }]),
      pages,
    });
    expect(grade.claims[0]?.failure).toBe("quote_not_in_page");
    expect(grade.score).toBe(0);
  });

  it("rejects a value the quote does not state", () => {
    const grade = gradeClaims({
      task,
      answerText: answer([{ ...priceClaim, value: 12 }]),
      pages,
    });
    expect(grade.claims[0]?.failure).toBe("value_not_in_quote");
  });

  it("rejects a URL that was never fetched", () => {
    const grade = gradeClaims({
      task,
      answerText: answer([{ ...priceClaim, url: "https://other.example/" }]),
      pages,
    });
    expect(grade.claims[0]?.failure).toBe("url_not_fetched");
  });

  it("does not reward extra prose or unknown fields", () => {
    const padded = gradeClaims({
      task,
      answerText: answer([
        priceClaim,
        materialClaim,
        { field: "color", value: "clear", url: page.url, quote: "glass" },
      ]),
      pages,
    });
    expect(padded.score).toBe(1);
    expect(padded.countedClaims).toBe(2);
  });

  it("zeroes an item that breaks a constraint", () => {
    const expensive = {
      ...page,
      content: page.content.replace("14.99", "24.99"),
    };
    const grade = gradeClaims({
      task,
      answerText: answer([
        {
          ...priceClaim,
          value: 24.99,
          quote: "The Acme Glass Bottle costs $24.99",
        },
        materialClaim,
      ]),
      pages: fetchedPagesFromItems([expensive]),
    });
    expect(grade.precision).toBe(1);
    expect(grade.recall).toBe(0);
  });

  it("scores 0 when the answer is not JSON", () => {
    const grade = gradeClaims({ task, answerText: "Here is a report.", pages });
    expect(grade.parsed).toBe(false);
    expect(grade.score).toBe(0);
  });
});

describe("datesIn", () => {
  it("reads ISO and written dates", () => {
    expect(datesIn("on March 3, 2024 and 2024-03-04 and 5 March 2024")).toEqual(
      ["2024-03-04", "2024-03-03", "2024-03-05"]
    );
  });
});
