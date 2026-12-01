import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { Validator } from "@langchain/core/utils/json_schema";
import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { convertAGUIToolToLangChain } from "../tools";

type ToolParameters = Parameters<
  typeof convertAGUIToolToLangChain
>[0]["parameters"];

function makeTool(parameters: ToolParameters) {
  return convertAGUIToolToLangChain({
    name: "set_preferences",
    description: "Set preferences",
    parameters,
  });
}

const closedConfig = {
  type: "object" as const,
  properties: { mode: { type: "string" as const } },
  required: ["mode"],
  additionalProperties: false,
};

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
              { type: "array", items: { type: "integer" } },
            ],
          },
        },
      },
    });

    const schema = tool.schema as ZodType;
    expect(schema.safeParse({ values: ["blue", true, [1]] }).success).toBe(
      true,
    );
    expect(schema.safeParse({ values: [[1.5]] }).success).toBe(false);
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
              { type: "array", items: { type: "integer" } },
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

  it("rejects extra fields in a closed alternative at runtime and in the model schema", () => {
    const tool = makeTool({
      type: "object",
      required: ["config"],
      properties: { config: { anyOf: [closedConfig, { type: "null" }] } },
    });
    const runtime = tool.schema as ZodType;
    const modelSchema = convertToOpenAITool(tool).function.parameters;
    expect(modelSchema).toMatchObject({ type: "object" });
    const model = new Validator(
      modelSchema as ConstructorParameters<typeof Validator>[0],
      "7",
    );

    const valid = { config: { mode: "blue" } };
    const extraField = { config: { mode: "blue", extra: true } };
    expect(runtime.safeParse(valid).success).toBe(true);
    expect(model.validate(valid).valid).toBe(true);
    expect(runtime.safeParse(extraField).success).toBe(false);
    expect(model.validate(extraField).valid).toBe(false);
    expect(model.validate({ config: null }).valid).toBe(true);
  });

  it.each([
    {
      name: "an open object alternative",
      config: {
        anyOf: [{ type: "object", required: ["mode"] }, { type: "null" }],
      },
      valid: [null, { mode: null }, { mode: "blue" }],
      invalid: [{}],
    },
    {
      name: "an alternative with a catchall schema",
      config: {
        anyOf: [
          {
            type: "object",
            required: ["mode"],
            additionalProperties: { type: "string" },
          },
          { type: "null" },
        ],
      },
      valid: [null, { mode: "blue" }],
      invalid: [{}, { mode: null }, { mode: "blue", extra: 1 }],
    },
    {
      name: "a sibling catchall on an untyped union",
      config: {
        additionalProperties: { type: "string" },
        anyOf: [{ type: "object" }, { type: "null" }],
      },
      valid: [null, {}, { extra: "blue" }],
      invalid: [{ extra: 1 }, false],
    },
    {
      name: "catchalls with independently scoped declared properties",
      config: {
        properties: { mode: { type: "string" } },
        additionalProperties: { type: "integer" },
        required: ["mode"],
        anyOf: [
          {
            type: "object",
            properties: {
              mode: { type: "string" },
              count: { type: "number" },
            },
            additionalProperties: { type: "number" },
            required: ["count"],
          },
          { type: "null" },
        ],
      },
      valid: [null, { mode: "blue", count: 2, extra: 3 }],
      invalid: [
        { count: 2 },
        { mode: "blue" },
        { mode: "blue", count: 2.5 },
        { mode: "blue", count: 2, extra: "red" },
        { mode: "blue", count: 2, extra: 3.5 },
      ],
    },
    {
      name: "a catchall with required property names containing slash and tilde",
      config: {
        anyOf: [
          {
            type: "object",
            required: ["a/b", "a~b"],
            additionalProperties: { type: "string" },
          },
          { type: "null" },
        ],
      },
      valid: [null, { "a/b": "blue", "a~b": "red", extra: "green" }],
      invalid: [
        { "a~b": "red" },
        { "a/b": "blue", "a~b": 1 },
        { "a/b": "blue", "a~b": "red", extra: 1 },
      ],
    },
    {
      name: "object constraints alongside an untyped union",
      config: {
        properties: { mode: { type: "string" } },
        required: ["mode"],
        anyOf: [{ type: "object" }, { type: "null" }],
      },
      valid: [null, { mode: "blue" }],
      invalid: [{}, { mode: 123 }, { mode: null }],
    },
  ] satisfies {
    name: string;
    config: ToolParameters;
    valid: unknown[];
    invalid: unknown[];
  }[])(
    "enforces required keys in $name at runtime and in the model schema",
    ({ config, valid, invalid }) => {
      const tool = makeTool({
        type: "object",
        properties: { config },
        required: ["config"],
      });
      const runtime = tool.schema as ZodType;
      const parameters = convertToOpenAITool(tool).function.parameters;
      expect(parameters).toMatchObject({
        type: "object",
        properties: { config: { anyOf: expect.any(Array) } },
      });
      const model = new Validator(
        parameters as ConstructorParameters<typeof Validator>[0],
        "7",
      );

      for (const config of valid) {
        expect(runtime.safeParse({ config }).success).toBe(true);
        expect(model.validate({ config }).valid).toBe(true);
      }
      for (const config of invalid) {
        expect(runtime.safeParse({ config }).success).toBe(false);
        expect(model.validate({ config }).valid).toBe(false);
      }
    },
  );

  it("rejects an alternative that requires an undeclared key on a closed object", () => {
    expect(() =>
      makeTool({
        type: "object",
        properties: {
          config: {
            anyOf: [
              {
                type: "object",
                required: ["mode"],
                additionalProperties: false,
              },
              { type: "null" },
            ],
          },
        },
      }),
    ).toThrow(/required.*closed object/);
  });

  it.each(["toString", "__proto__"])(
    "rejects an undeclared required key called %s that would collide with the object prototype",
    (key) => {
      expect(() =>
        makeTool({
          type: "object",
          properties: {
            config: {
              anyOf: [{ type: "object", required: [key] }, { type: "null" }],
            },
          },
        }),
      ).toThrow(/cannot represent undeclared required key/i);
    },
  );

  it.each(["toString", "__proto__", "constructor"])(
    "rejects an optional declared property called %s in an object alternative",
    (key) => {
      expect(() =>
        makeTool({
          type: "object",
          properties: {
            config: {
              anyOf: [
                { type: "object", properties: { [key]: { type: "string" } } },
                { type: "null" },
              ],
            },
          },
        }),
      ).toThrow(/collides with the object prototype/);
    },
  );

  it("keeps the legacy typed schema when an alternative declares a prototype key", () => {
    const config = {
      type: "object",
      properties: { mode: { type: "string" } },
      required: ["mode"],
    } satisfies ToolParameters;
    const composed = makeTool({
      type: "object",
      properties: {
        config: {
          ...config,
          anyOf: [
            {
              type: "object",
              properties: { toString: { type: "string" as const } },
            },
            { type: "null" },
          ],
        },
      },
    });
    const legacy = makeTool({ type: "object", properties: { config } });

    expect(convertToOpenAITool(composed)).toEqual(convertToOpenAITool(legacy));
    expect(
      (composed.schema as ZodType).safeParse({ config: { mode: "blue" } })
        .success,
    ).toBe(true);
  });

  it("rejects a sibling catchall when the model schema would lose a closed alternative", () => {
    expect(() =>
      makeTool({
        type: "object",
        properties: {
          config: {
            additionalProperties: { type: "string" },
            anyOf: [closedConfig, { type: "null" }],
          },
        },
      }),
    ).toThrow(/anyOf.*sibling object constraints/);
  });

  it("rejects object sibling constraints it cannot preserve on an alternative", () => {
    expect(() =>
      makeTool({
        type: "object",
        properties: {
          config: {
            properties: { extra: { type: "string" } },
            anyOf: [closedConfig, { type: "null" }],
          },
        },
      }),
    ).toThrow(/anyOf.*sibling object constraints/);
  });

  it("keeps the legacy object schema when anyOf branches only specify required fields", () => {
    const base = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
    } as const;
    const tool = makeTool({
      ...base,
      anyOf: [{ required: ["a"] }, { required: ["b"] }],
    });

    expect(convertToOpenAITool(tool)).toEqual(
      convertToOpenAITool(makeTool(base)),
    );
    const schema = tool.schema as ZodType;
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ a: 1 }).success).toBe(false);
  });

  it("keeps a legacy string property when anyOf branches only specify formats", () => {
    const base = {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    } satisfies ToolParameters;
    const composed = {
      ...base,
      properties: {
        value: {
          ...base.properties.value,
          anyOf: [{ format: "date" }, { format: "date-time" }],
        },
      },
    } as unknown as ToolParameters;

    expect(convertToOpenAITool(makeTool(composed))).toEqual(
      convertToOpenAITool(makeTool(base)),
    );
  });

  it("keeps the legacy closed object schema when anyOf cannot preserve its closure", () => {
    const base = {
      type: "object",
      properties: { id: { type: "string" }, email: { type: "string" } },
      additionalProperties: false,
    } as const;
    const tool = makeTool({
      ...base,
      anyOf: [
        { type: "object", required: ["id"] },
        { type: "object", required: ["email"] },
      ],
    });
    const legacy = makeTool(base);

    expect(convertToOpenAITool(tool)).toEqual(convertToOpenAITool(legacy));
    const input = { id: "blue", extra: true };
    expect((tool.schema as ZodType).parse(input)).toEqual(
      (legacy.schema as ZodType).parse(input),
    );
  });

  it("rejects a closed object constraint alongside anyOf with an implicit type", () => {
    expect(() =>
      makeTool({
        type: "object",
        properties: {
          config: {
            additionalProperties: false,
            anyOf: [closedConfig, { type: "null" }],
          },
        },
      }),
    ).toThrow(/anyOf.*additionalProperties: false/);
  });

  it("allows additionalProperties false when the alternatives cannot match objects", () => {
    const tool = makeTool({
      type: "object",
      required: ["label"],
      properties: {
        label: {
          additionalProperties: false,
          anyOf: [{ type: "string" }, { anyOf: [{ type: "null" }] }],
        },
      },
    });

    const schema = tool.schema as ZodType;
    expect(schema.safeParse({ label: "blue" }).success).toBe(true);
    expect(schema.safeParse({ label: null }).success).toBe(true);
    expect(schema.safeParse({ label: {} }).success).toBe(false);
  });

  it("keeps the legacy object schema when a closed singleton would become an intersection member", () => {
    const base = {
      type: "object",
      properties: { config: { type: "object" } },
    } as const;
    const tool = makeTool({
      ...base,
      properties: {
        config: {
          ...base.properties.config,
          anyOf: [{ anyOf: [closedConfig] }],
        },
      },
    });
    expect(convertToOpenAITool(tool)).toEqual(
      convertToOpenAITool(makeTool(base)),
    );
  });

  it("rejects an unsupported alternative when there is no typed base", () => {
    expect(() =>
      makeTool({
        type: "object",
        properties: { config: { anyOf: [{ required: ["mode"] }] } },
      }),
    ).toThrow("Invalid JSON schema");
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

  it.each([
    { name: "empty list", anyOf: [] },
    { name: "null list", anyOf: null },
    { name: "object in place of a list", anyOf: {} },
    { name: "null alternative", anyOf: [null] },
    { name: "nested empty list", anyOf: [{ anyOf: [] }] },
    {
      name: "null catchall in an object alternative",
      anyOf: [{ type: "object", additionalProperties: null }],
    },
    {
      name: "nested malformed list alongside object constraints",
      anyOf: [
        {
          required: ["mode"],
          anyOf: [{ anyOf: null }, { type: "null" }],
        },
      ],
    },
  ])(
    "preserves legacy validation with a typed base and a $name",
    ({ anyOf }) => {
      const base = {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      } satisfies ToolParameters;
      const composed = {
        ...base,
        properties: { value: { ...base.properties.value, anyOf } },
      } as unknown as ToolParameters;
      const tool = makeTool(composed);

      expect(convertToOpenAITool(tool)).toEqual(
        convertToOpenAITool(makeTool(base)),
      );
      const schema = tool.schema as ZodType;
      expect(schema.safeParse({ value: "blue" }).success).toBe(true);
      expect(schema.safeParse({ value: 1 }).success).toBe(false);
      expect(schema.safeParse({}).success).toBe(false);
    },
  );

  it("rejects a null alternative without a usable typed base", () => {
    const parameters = {
      type: "object",
      properties: { value: { anyOf: [null] } },
    } as unknown as ToolParameters;
    expect(() => makeTool(parameters)).toThrow(/anyOf.*schema/);
  });
});
