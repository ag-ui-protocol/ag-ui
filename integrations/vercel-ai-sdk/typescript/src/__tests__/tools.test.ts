import { describe, expect, it } from "vitest";
import {
  convertJsonSchemaToZodSchema,
  convertToolToVerlAISDKTools,
} from "../index";

describe("convertJsonSchemaToZodSchema — integer parameters", () => {
  it("accepts required integer parameters and enforces integer validation", () => {
    const schema = convertJsonSchemaToZodSchema(
      {
        type: "object",
        properties: {
          quantity: { type: "integer", description: "How many items" },
          retryCount: { type: "integer" },
        },
        required: ["quantity", "retryCount"],
      },
      true,
    );

    expect(schema.safeParse({ quantity: 3, retryCount: 0 }).success).toBe(true);
    expect(schema.safeParse({ quantity: 2.5, retryCount: 0 }).success).toBe(false);
    expect(schema.safeParse({ quantity: "3", retryCount: 0 }).success).toBe(false);
    expect((schema as any).shape.quantity.description).toBe("How many items");
  });

  it("supports optional integer parameters and arrays of integers", () => {
    const schema = convertJsonSchemaToZodSchema(
      {
        type: "object",
        properties: {
          limit: { type: "integer" },
          ids: { type: "array", items: { type: "integer" } },
        },
        required: ["ids"],
      },
      true,
    );

    expect(schema.safeParse({ ids: [1, 2] }).success).toBe(true);
    expect(schema.safeParse({ limit: 5, ids: [1, 2] }).success).toBe(true);
    expect(schema.safeParse({ limit: 1.5, ids: [1] }).success).toBe(false);
    expect(schema.safeParse({ ids: [1, 2.5] }).success).toBe(false);
  });

  it("converts AG-UI tools with integer parameters via convertToolToVerlAISDKTools", () => {
    const tools = convertToolToVerlAISDKTools([
      {
        name: "set_quantity",
        description: "Set the cart quantity",
        parameters: {
          type: "object",
          properties: {
            quantity: { type: "integer", description: "Cart quantity" },
          },
          required: ["quantity"],
        },
      },
    ]);

    const params = (tools.set_quantity as any).parameters;
    expect(params.safeParse({ quantity: 3 }).success).toBe(true);
    expect(params.safeParse({ quantity: 2.5 }).success).toBe(false);
  });
});
