import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { convertAGUIToolToLangChain } from "../tools";

function makeTool(
  parameters: Parameters<typeof convertAGUIToolToLangChain>[0]["parameters"],
) {
  return convertAGUIToolToLangChain({
    name: "set_preferences",
    description: "Set preferences",
    parameters,
  });
}

describe("anyOf tool parameters", () => {
  it("preserves mixed alternatives in array items and in the model tool schema", () => {
    const tool = makeTool({
      type: "object",
      required: ["values"],
      properties: {
        values: {
          type: "array",
          items: {
            description: "A preference value",
            anyOf: [
              { type: "string" },
              { type: "boolean" },
              { type: "array", items: { type: "number" } },
            ],
          },
        },
      },
    });

    const schema = tool.schema as ZodType;
    expect(schema.safeParse({ values: ["blue", true, [1]] }).success).toBe(
      true,
    );
    expect(schema.safeParse({ values: [null] }).success).toBe(false);
    expect(convertToOpenAITool(tool).function.parameters).toMatchObject({
      type: "object",
      required: ["values"],
      properties: {
        values: {
          type: "array",
          items: {
            description: "A preference value",
            anyOf: [
              { type: "string" },
              { type: "boolean" },
              { type: "array", items: { type: "number" } },
            ],
          },
        },
      },
    });
  });

  it("distinguishes an explicit null from an omitted property", () => {
    const nullableText = {
      anyOf: [{ type: "string" }, { type: "null" }],
    } as const;
    const tool = makeTool({
      type: "object",
      required: ["label"],
      properties: { label: nullableText, hint: nullableText },
    });

    const schema = tool.schema as ZodType;
    expect(schema.safeParse({ label: null }).success).toBe(true);
    expect(schema.safeParse({ label: "blue", hint: null }).success).toBe(true);
    expect(schema.safeParse({ hint: null }).success).toBe(false);
    expect(schema.safeParse({ label: false }).success).toBe(false);
  });

  it("preserves fields when an object matches more than one alternative", () => {
    const tool = makeTool({
      type: "object",
      properties: {
        source: {
          anyOf: [
            {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
            },
            {
              type: "object",
              properties: {
                name: { type: "string" },
                count: { type: "number" },
              },
              required: ["name", "count"],
              additionalProperties: false,
            },
          ],
        },
      },
    });

    const input = { source: { name: "blue", count: 3 } };
    const schema = tool.schema as ZodType;
    expect(schema.parse(input)).toEqual(input);
    expect(convertToOpenAITool(tool).function.parameters).toMatchObject({
      properties: {
        source: {
          anyOf: [
            { type: "object", additionalProperties: true },
            { type: "object", additionalProperties: false },
          ],
        },
      },
    });
  });

  it("accepts a single alternative", () => {
    const tool = makeTool({
      type: "object",
      required: ["value"],
      properties: {
        value: { anyOf: [{ anyOf: [{ type: "string" }, { type: "number" }] }] },
      },
    });

    const schema = tool.schema as ZodType;
    expect(schema.safeParse({ value: "blue" }).success).toBe(true);
    expect(schema.safeParse({ value: 1 }).success).toBe(true);
    expect(schema.safeParse({ value: true }).success).toBe(false);
  });

  it("requires a value to satisfy a sibling type as well as an alternative", () => {
    const tool = makeTool({
      type: "object",
      required: ["value"],
      properties: {
        value: {
          type: "string",
          anyOf: [{ type: "number" }, { type: "boolean" }],
        },
      },
    });

    const schema = tool.schema as ZodType;
    expect(schema.safeParse({ value: "blue" }).success).toBe(false);
    expect(schema.safeParse({ value: 1 }).success).toBe(false);
  });

  it("allows array items to be constrained by the alternatives", () => {
    const tool = makeTool({
      type: "object",
      required: ["value"],
      properties: {
        value: {
          type: "array",
          anyOf: [
            { type: "array", items: { type: "number" } },
            { type: "null" },
          ],
        },
      },
    });

    const schema = tool.schema as ZodType;
    expect(schema.safeParse({ value: [3] }).success).toBe(true);
    expect(schema.safeParse({ value: ["blue"] }).success).toBe(false);
    expect(schema.safeParse({ value: null }).success).toBe(false);
  });

  it("rejects an empty list of alternatives", () => {
    expect(() =>
      makeTool({
        type: "object",
        properties: { value: { anyOf: [] } },
      }),
    ).toThrow("anyOf must contain at least one schema");
  });
});
