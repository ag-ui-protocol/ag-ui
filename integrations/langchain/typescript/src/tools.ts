import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";

/**
 * JSON Schema type definition
 */
interface JsonSchema {
  type?:
    | "object"
    | "string"
    | "number"
    | "integer"
    | "boolean"
    | "array"
    | "null";
  anyOf?: readonly JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
}

/**
 * AG-UI Tool definition
 */
interface AGUITool {
  name: string;
  description: string;
  parameters: JsonSchema;
}

class UnsupportedToolSchemaError extends Error {}

function canMatchObject(schema: JsonSchema): boolean {
  if (schema.type !== undefined && schema.type !== "object") {
    return false;
  }
  if (schema.anyOf === undefined) {
    return true;
  }
  validateAnyOfList(schema.anyOf);
  return schema.anyOf.some(canMatchObject);
}

function convertsToClosedObject(schema: JsonSchema): boolean {
  if (schema.anyOf === undefined) {
    return schema.type === "object" && schema.additionalProperties === false;
  }
  return (
    schema.type === undefined &&
    schema.anyOf.length === 1 &&
    convertsToClosedObject(schema.anyOf[0])
  );
}

function validateAnyOfList(anyOf: readonly JsonSchema[]): void {
  if (!Array.isArray(anyOf) || anyOf.length === 0) {
    throw new UnsupportedToolSchemaError(
      "anyOf must contain at least one schema",
    );
  }
  if (
    anyOf.some(
      (branch) =>
        typeof branch !== "boolean" &&
        (branch === null ||
          typeof branch !== "object" ||
          Array.isArray(branch)),
    )
  ) {
    throw new UnsupportedToolSchemaError(
      "anyOf alternatives must be JSON schemas",
    );
  }
}

function convertAlternativeWithObjectSiblings(
  branch: JsonSchema,
  baseSchema: JsonSchema,
): z.ZodSchema {
  if (!canMatchObject(branch)) {
    return convertJsonSchemaToZod(branch, true, true);
  }

  const siblingKeys = Object.keys(baseSchema.properties ?? {});
  const branchProperties = branch.properties ?? {};
  const hasSiblingCatchall =
    typeof baseSchema.additionalProperties === "object";
  const canAddProperties =
    branch.additionalProperties !== false &&
    typeof branch.additionalProperties !== "object" &&
    siblingKeys.every((key) => !Object.hasOwn(branchProperties, key));
  const canPreserveSiblings = hasSiblingCatchall
    ? branch.additionalProperties !== false
    : siblingKeys.length === 0 || canAddProperties;
  if (
    branch.type !== "object" ||
    branch.anyOf !== undefined ||
    !canPreserveSiblings
  ) {
    throw new UnsupportedToolSchemaError(
      "Unsupported anyOf composition: cannot preserve sibling object constraints",
    );
  }

  if (hasSiblingCatchall) {
    // Each catchall is scoped to its own set of declared properties.
    return z.intersection(
      convertJsonSchemaToZod({ ...baseSchema, type: "object" }, true, true),
      convertJsonSchemaToZod(branch, true, true),
    );
  }

  return convertJsonSchemaToZod(
    {
      ...branch,
      properties: { ...baseSchema.properties, ...branchProperties },
      required: [...(baseSchema.required ?? []), ...(branch.required ?? [])],
    },
    true,
    true,
  );
}

function convertAnyOf(
  baseSchema: JsonSchema,
  anyOf: readonly JsonSchema[],
  required: boolean,
): z.ZodSchema {
  // Without an explicit type, object keywords still apply to object values.
  const hasObjectSiblings =
    baseSchema.type === undefined &&
    (Object.keys(baseSchema.properties ?? {}).length > 0 ||
      (baseSchema.required?.length ?? 0) > 0 ||
      typeof baseSchema.additionalProperties === "object");
  const [first, second, ...rest] = anyOf.map((branch) =>
    hasObjectSiblings
      ? convertAlternativeWithObjectSiblings(branch, baseSchema)
      : convertJsonSchemaToZod(branch, true, true),
  );

  // LangChain's Zod 3 serializer drops additionalProperties: false from
  // direct intersection members. A singleton anyOf becomes its only branch.
  const hasClosedSibling =
    (baseSchema.type === undefined || baseSchema.type === "object") &&
    baseSchema.additionalProperties === false &&
    anyOf.some(canMatchObject);
  const hasClosedSingleton =
    baseSchema.type === "object" &&
    anyOf.length === 1 &&
    convertsToClosedObject(anyOf[0]);
  if (hasClosedSibling || hasClosedSingleton) {
    throw new UnsupportedToolSchemaError(
      "Unsupported anyOf composition: cannot preserve additionalProperties: false",
    );
  }

  let schema = second ? z.union([first, second, ...rest]) : first;
  if (baseSchema.type !== undefined) {
    schema = z.intersection(
      convertJsonSchemaToZod(baseSchema, true, true),
      schema,
    );
  }
  if (baseSchema.description !== undefined) {
    schema = schema.describe(baseSchema.description);
  }
  return required ? schema : schema.optional();
}

/**
 * Converts JSON Schema to Zod schema
 */
function convertJsonSchemaToZod(
  jsonSchema: JsonSchema,
  required: boolean,
  inAnyOf = false,
): z.ZodSchema {
  if (jsonSchema.anyOf !== undefined) {
    const { anyOf, ...baseSchema } = jsonSchema;

    try {
      validateAnyOfList(anyOf);
      return convertAnyOf(baseSchema, anyOf, required);
    } catch (error) {
      if (
        !(error instanceof UnsupportedToolSchemaError) ||
        inAnyOf ||
        baseSchema.type === undefined ||
        baseSchema.type === "null"
      ) {
        throw error;
      }
      // The previous converter used the typed base and ignored anyOf, including
      // malformed alternatives. Keep that behavior for unusable compositions.
      return convertJsonSchemaToZod(baseSchema, required);
    }
  }

  if (jsonSchema.type === "object") {
    const spec: { [key: string]: z.ZodSchema } = {};

    if (
      !inAnyOf &&
      (!jsonSchema.properties || !Object.keys(jsonSchema.properties).length)
    ) {
      return !required ? z.object(spec).optional() : z.object(spec);
    }

    for (const [key, value] of Object.entries(jsonSchema.properties ?? {})) {
      if (inAnyOf && Object.hasOwn(Object.prototype, key)) {
        throw new UnsupportedToolSchemaError(
          `Cannot represent declared key ${JSON.stringify(key)} because it collides with the object prototype`,
        );
      }
      spec[key] = convertJsonSchemaToZod(
        value,
        jsonSchema.required ? jsonSchema.required.includes(key) : false,
        inAnyOf,
      );
    }
    const catchallSchema =
      inAnyOf && typeof jsonSchema.additionalProperties === "object"
        ? jsonSchema.additionalProperties
        : undefined;
    if (catchallSchema === null) {
      throw new UnsupportedToolSchemaError(
        "additionalProperties must be a boolean or a JSON schema",
      );
    }
    const catchall =
      catchallSchema === undefined
        ? undefined
        : convertJsonSchemaToZod(catchallSchema, true, true);
    if (inAnyOf) {
      for (const key of jsonSchema.required ?? []) {
        if (Object.hasOwn(spec, key)) {
          continue;
        }
        if (jsonSchema.additionalProperties === false) {
          throw new UnsupportedToolSchemaError(
            "Cannot require an undeclared required key on a closed object",
          );
        }
        if (Object.hasOwn(Object.prototype, key)) {
          throw new UnsupportedToolSchemaError(
            `Cannot represent undeclared required key ${JSON.stringify(key)} because it collides with the object prototype`,
          );
        }
        // Convert the catchall separately so the serializer never references a
        // promoted property using an unescaped JSON Pointer.
        spec[key] = catchallSchema
          ? convertJsonSchemaToZod(catchallSchema, true, true)
          : z.unknown().refine((value) => value !== undefined);
      }
    }
    const objectSchema = z.object(spec);
    let schema: z.ZodSchema = objectSchema;
    if (inAnyOf) {
      // Zod returns the first matching alternative. An open object must
      // preserve fields even when they are only declared in a later one.
      if (jsonSchema.additionalProperties === false) {
        schema = objectSchema.strict();
      } else if (catchall) {
        schema = objectSchema.catchall(catchall);
      } else {
        schema = objectSchema.passthrough();
      }
    }
    schema = schema.describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "string") {
    let schema = z.string().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "number") {
    let schema = z.number().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "integer") {
    let schema = z
      .number()
      .int()
      .describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "boolean") {
    let schema = z.boolean().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "null") {
    const schema = z.null().describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  } else if (jsonSchema.type === "array") {
    if (!jsonSchema.items && !inAnyOf) {
      throw new Error("Array type must have items property");
    }
    const itemSchema = jsonSchema.items
      ? convertJsonSchemaToZod(jsonSchema.items, true, inAnyOf)
      : z.unknown();
    let schema = z.array(itemSchema).describe(jsonSchema.description ?? "");
    return required ? schema : schema.optional();
  }
  throw new UnsupportedToolSchemaError("Invalid JSON schema");
}

export type LangChainToolWithName = {
  type: "function";
  name?: string;
  function: {
    name: string;
    description: string;
    parameters: any;
  };
};

/**
 * Converts AG-UI Tool to LangChain DynamicStructuredTool
 */
export function convertAGUIToolToLangChain(
  tool: AGUITool,
): DynamicStructuredTool {
  const schema = convertJsonSchemaToZod(tool.parameters, true) as z.ZodTypeAny;

  // Use explicit type annotation to avoid TS2589 "Type instantiation is excessively deep"
  // caused by DynamicStructuredTool's complex generic inference
  const toolInstance: DynamicStructuredTool =
    new (DynamicStructuredTool as any)({
      name: tool.name,
      description: tool.description,
      schema: schema,
      func: async () => {
        return "";
      },
    });
  return toolInstance;
}

/**
 * Converts array of AG-UI Tools to LangChain DynamicStructuredTools
 */
export function convertAGUIToolsToLangChain(
  tools: AGUITool[],
): DynamicStructuredTool[] {
  return tools.map(convertAGUIToolToLangChain);
}
