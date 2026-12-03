import { isPlainObject, parseOpenApiSpec, type PlainObject } from "./parser.js";
import { resolveLocalRef } from "./ref-resolver.js";
import type { ComparisonResult, Diagnostic, Finding, SpecSource } from "./types.js";

const HTTP_METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
] as const;

const COMPOSITION_KEYWORDS = ["allOf", "oneOf", "anyOf", "not"] as const;

interface OperationEntry {
  method: string;
  path: string;
  operation: PlainObject;
  responses?: PlainObject;
}

interface JsonMediaEntry {
  mediaType: string;
  essence: string;
  mediaObject: PlainObject;
}

interface CompareContext {
  baseRoot: PlainObject;
  headRoot: PlainObject;
  method: string;
  path: string;
  findings: Finding[];
  diagnostics: Diagnostic[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    return (
      compareStrings(a.path, b.path) ||
      compareStrings(a.method, b.method) ||
      compareStrings(a.rule, b.rule) ||
      compareStrings(a.statusCode ?? "", b.statusCode ?? "") ||
      compareStrings(a.field ?? "", b.field ?? "") ||
      compareStrings(a.message, b.message)
    );
  });
}

function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  const unique: Diagnostic[] = [];

  for (const diag of diagnostics) {
    const key = [
      diag.code,
      diag.side ?? "",
      diag.method ?? "",
      diag.path ?? "",
      diag.location,
      diag.ref ?? "",
      diag.keyword ?? "",
      diag.message,
    ].join("\0");
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(diag);
    }
  }

  return unique.sort((a, b) => {
    return (
      compareStrings(a.side ?? "", b.side ?? "") ||
      compareStrings(a.path ?? "", b.path ?? "") ||
      compareStrings(a.method ?? "", b.method ?? "") ||
      compareStrings(a.location, b.location) ||
      compareStrings(a.code, b.code) ||
      compareStrings(a.message, b.message)
    );
  });
}

function formatFieldPath(parentPath: string, propName: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(propName)) {
    return `${parentPath}.${propName}`;
  }
  const escaped = propName.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `${parentPath}['${escaped}']`;
}

function getMediaTypeEssence(mediaType: string): string {
  return mediaType.split(";")[0]!.trim().toLowerCase();
}

function isJsonMediaType(mediaType: string): boolean {
  const essence = getMediaTypeEssence(mediaType);
  return essence === "application/json" || essence === "text/json" || essence.endsWith("+json");
}

function matchSuccessResponses(base: PlainObject, head: PlainObject) {
  const explicitCodes = [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter((code) => /^2\d\d$/.test(code))
    .sort(compareStrings);
  const baseRange = Object.keys(base).find((code) => /^2[xX]{2}$/.test(code));
  const headRange = Object.keys(head).find((code) => /^2[xX]{2}$/.test(code));
  const pairs: Array<{ statusCode: string; baseKey: string; headKey: string }> = [];

  for (const statusCode of explicitCodes) {
    const baseKey = Object.hasOwn(base, statusCode) ? statusCode : baseRange;
    const headKey = Object.hasOwn(head, statusCode) ? statusCode : headRange;
    if (baseKey && headKey) {
      pairs.push({ statusCode, baseKey, headKey });
    }
  }
  if (baseRange && headRange && explicitCodes.length < 100) {
    pairs.push({ statusCode: "2XX", baseKey: baseRange, headKey: headRange });
  }
  return pairs;
}

function extractRequiredSet(requiredValue: unknown): Set<string> {
  if (!Array.isArray(requiredValue)) {
    return new Set();
  }
  const result = new Set<string>();
  for (const item of requiredValue) {
    if (typeof item === "string") {
      result.add(item);
    }
  }
  return result;
}

function isObjectSchema(schema: PlainObject): boolean {
  if (schema.type === "object") {
    return true;
  }
  return (
    schema.type === undefined &&
    (isPlainObject(schema.properties) || Array.isArray(schema.required))
  );
}

function isEmptyGenericSchema(schema: PlainObject): boolean {
  return (
    schema.type === undefined &&
    schema.properties === undefined &&
    schema.required === undefined &&
    schema.items === undefined &&
    schema.enum === undefined
  );
}

function isArraySchema(schema: PlainObject): boolean {
  return schema.type === "array" || (schema.type === undefined && schema.items !== undefined);
}

function isStringEnumSchema(schema: PlainObject): boolean {
  if (!Array.isArray(schema.enum)) {
    return false;
  }
  if (schema.type === "string") {
    return true;
  }
  return (
    schema.type === undefined &&
    schema.enum.length > 0 &&
    schema.enum.every((value) => typeof value === "string")
  );
}

function checkUnsupportedComposition(
  schema: PlainObject,
  side: "base" | "head",
  location: string,
  method: string,
  path: string,
  diagnostics: Diagnostic[],
): boolean {
  let found = false;
  for (const keyword of COMPOSITION_KEYWORDS) {
    if (schema[keyword] !== undefined) {
      found = true;
      diagnostics.push({
        code: "UNSUPPORTED_SCHEMA_COMPOSITION",
        side,
        method,
        path,
        location,
        keyword,
        message: `Unsupported schema composition keyword "${keyword}" at ${location} in ${side} specification prevents comparison.`,
      });
    }
  }
  return found;
}

function extractOperations(
  root: PlainObject,
  side: "base" | "head",
  diagnostics: Diagnostic[],
): { operations: Map<string, OperationEntry>; unresolvedPaths: Set<string> } {
  const operations = new Map<string, OperationEntry>();
  const unresolvedPaths = new Set<string>();
  const pathsObj = root.paths as PlainObject;

  for (const path of Object.keys(pathsObj)) {
    if (path.startsWith("x-")) {
      continue;
    }
    const rawPathItem = pathsObj[path];
    const resolvedPathItem = resolveLocalRef(root, rawPathItem, {
      side,
      path,
      location: `paths["${path}"]`,
      activeRefs: new Set(),
    });

    if (!resolvedPathItem.ok) {
      diagnostics.push(resolvedPathItem.diagnostic);
      unresolvedPaths.add(path);
      continue;
    }

    const pathItem = resolvedPathItem.value;
    for (const methodLower of HTTP_METHODS) {
      if (!Object.hasOwn(pathItem, methodLower) || pathItem[methodLower] === undefined) {
        continue;
      }

      const method = methodLower.toUpperCase();
      const rawOperation = pathItem[methodLower];
      if (!isPlainObject(rawOperation)) {
        diagnostics.push({
          code: "INVALID_SPEC",
          side,
          method,
          path,
          location: `${method} ${path}`,
          message: `Operation ${method} ${path} in ${side} specification must be an object.`,
        });
        unresolvedPaths.add(path);
        continue;
      }

      const responses = isPlainObject(rawOperation.responses) ? rawOperation.responses : undefined;
      if (!responses) {
        diagnostics.push({
          code: "INVALID_SPEC",
          side,
          method,
          path,
          location: `${method} ${path} responses`,
          message: `Expected "responses" object at ${method} ${path} in ${side} specification.`,
        });
      }

      operations.set(`${method} ${path}`, {
        method,
        path,
        operation: rawOperation,
        responses,
      });
    }
  }

  return { operations, unresolvedPaths };
}

function extractJsonMediaEntries(
  content: unknown,
  side: "base" | "head",
  method: string,
  path: string,
  location: string,
  diagnostics: Diagnostic[],
): JsonMediaEntry[] | undefined {
  if (content === undefined) {
    return [];
  }
  if (!isPlainObject(content)) {
    diagnostics.push({
      code: "INVALID_SPEC",
      side,
      method,
      path,
      location,
      message: `Expected a "content" object at ${location} in ${side} specification.`,
    });
    return undefined;
  }

  const entries: JsonMediaEntry[] = [];
  for (const mediaType of Object.keys(content)) {
    if (!isJsonMediaType(mediaType)) {
      continue;
    }
    const mediaObject = content[mediaType];
    if (!isPlainObject(mediaObject)) {
      diagnostics.push({
        code: "INVALID_SPEC",
        side,
        method,
        path,
        location: `${location} (${mediaType})`,
        message: `Expected media type object for "${mediaType}" at ${location} in ${side} specification.`,
      });
      continue;
    }
    entries.push({
      mediaType,
      essence: getMediaTypeEssence(mediaType),
      mediaObject,
    });
  }

  return entries;
}

function matchJsonMediaPairs(
  baseEntries: JsonMediaEntry[],
  headEntries: JsonMediaEntry[],
): Array<{ base: JsonMediaEntry; head: JsonMediaEntry }> {
  const pairs: Array<{ base: JsonMediaEntry; head: JsonMediaEntry }> = [];
  const usedHeadIndices = new Set<number>();

  for (const baseEntry of baseEntries) {
    let headIdx = headEntries.findIndex(
      (entry, index) => !usedHeadIndices.has(index) && entry.mediaType === baseEntry.mediaType,
    );
    if (headIdx === -1) {
      headIdx = headEntries.findIndex(
        (entry, index) => !usedHeadIndices.has(index) && entry.essence === baseEntry.essence,
      );
    }
    if (headIdx !== -1) {
      usedHeadIndices.add(headIdx);
      pairs.push({ base: baseEntry, head: headEntries[headIdx]! });
    }
  }

  return pairs;
}

function checkRequestEnumNarrowing(
  baseSchema: PlainObject,
  headSchema: PlainObject,
  fieldPath: string,
  ctx: CompareContext,
): void {
  if (!isStringEnumSchema(baseSchema)) {
    return;
  }

  const baseValues: string[] = [];
  const seenBaseValues = new Set<string>();
  for (const item of baseSchema.enum as unknown[]) {
    if (typeof item === "string" && !seenBaseValues.has(item)) {
      seenBaseValues.add(item);
      baseValues.push(item);
    }
  }

  let removedValues: string[] = [];
  if (headSchema.type !== undefined && headSchema.type !== "string") {
    if (Array.isArray(headSchema.enum)) {
      const headStrings = new Set(
        headSchema.enum.filter((value): value is string => typeof value === "string"),
      );
      removedValues = baseValues.filter((value) => !headStrings.has(value));
    } else {
      removedValues = baseValues;
    }
  } else if (Array.isArray(headSchema.enum)) {
    const headStrings = new Set(
      headSchema.enum.filter((value): value is string => typeof value === "string"),
    );
    removedValues = baseValues.filter((value) => !headStrings.has(value));
  }

  if (removedValues.length > 0) {
    ctx.findings.push({
      rule: "REQUEST_ENUM_VALUES_REMOVED",
      method: ctx.method,
      path: ctx.path,
      field: fieldPath,
      removedValues,
      message: `Existing clients can send ${removedValues.map((v) => `"${v}"`).join(", ")} for ${fieldPath} in the baseline, but the candidate removed ${removedValues.length === 1 ? "this enum value" : "these enum values"}: ${removedValues.join(", ")}.`,
    });
  }
}

type PreparedSchemaPair =
  | {
      ok: true;
      baseSchema: PlainObject;
      headSchema: PlainObject;
      baseActiveRefs: Set<string>;
      headActiveRefs: Set<string>;
      nextBaseObjects: Set<object>;
      nextHeadObjects: Set<object>;
    }
  | {
      ok: false;
    };

function requirementApplies(
  required: Set<string>,
  properties: PlainObject,
  propName: string,
  location: string,
  excludedKeyword: "readOnly" | "writeOnly",
  side: "base" | "head",
  activeRefs: Set<string>,
  ctx: CompareContext,
): boolean | undefined {
  if (!required.has(propName)) {
    return false;
  }
  if (!Object.hasOwn(properties, propName)) {
    return true;
  }
  const resolved = resolveLocalRef(side === "base" ? ctx.baseRoot : ctx.headRoot, properties[propName], {
    side,
    method: ctx.method,
    path: ctx.path,
    location,
    activeRefs,
  });
  if (!resolved.ok) {
    ctx.diagnostics.push(resolved.diagnostic);
    return undefined;
  }
  return resolved.value[excludedKeyword] !== true;
}

function prepareSchemaPair(
  baseRaw: unknown,
  headRaw: unknown,
  location: string,
  baseActiveRefs: Set<string>,
  headActiveRefs: Set<string>,
  baseActiveObjects: Set<object>,
  headActiveObjects: Set<object>,
  ctx: CompareContext,
): PreparedSchemaPair {
  const baseResolved = resolveLocalRef(ctx.baseRoot, baseRaw, {
    side: "base",
    method: ctx.method,
    path: ctx.path,
    location,
    activeRefs: baseActiveRefs,
  });
  if (!baseResolved.ok) {
    ctx.diagnostics.push(baseResolved.diagnostic);
    return { ok: false };
  }

  const headResolved = resolveLocalRef(ctx.headRoot, headRaw, {
    side: "head",
    method: ctx.method,
    path: ctx.path,
    location,
    activeRefs: headActiveRefs,
  });
  if (!headResolved.ok) {
    ctx.diagnostics.push(headResolved.diagnostic);
    return { ok: false };
  }

  const baseSchema = baseResolved.value;
  const headSchema = headResolved.value;

  if (baseActiveObjects.has(baseSchema)) {
    ctx.diagnostics.push({
      code: "RECURSIVE_REF",
      side: "base",
      method: ctx.method,
      path: ctx.path,
      location,
      message: `Circular schema structure (recursive YAML alias) at ${location} in base specification prevents comparison.`,
    });
    return { ok: false };
  }
  if (headActiveObjects.has(headSchema)) {
    ctx.diagnostics.push({
      code: "RECURSIVE_REF",
      side: "head",
      method: ctx.method,
      path: ctx.path,
      location,
      message: `Circular schema structure (recursive YAML alias) at ${location} in head specification prevents comparison.`,
    });
    return { ok: false };
  }

  const baseHasComposition = checkUnsupportedComposition(
    baseSchema,
    "base",
    location,
    ctx.method,
    ctx.path,
    ctx.diagnostics,
  );
  const headHasComposition = checkUnsupportedComposition(
    headSchema,
    "head",
    location,
    ctx.method,
    ctx.path,
    ctx.diagnostics,
  );
  if (baseHasComposition || headHasComposition) {
    return { ok: false };
  }

  const nextBaseObjects = new Set(baseActiveObjects);
  nextBaseObjects.add(baseSchema);
  const nextHeadObjects = new Set(headActiveObjects);
  nextHeadObjects.add(headSchema);

  return {
    ok: true,
    baseSchema,
    headSchema,
    baseActiveRefs: baseResolved.activeRefs,
    headActiveRefs: headResolved.activeRefs,
    nextBaseObjects,
    nextHeadObjects,
  };
}

function compareRequestSchemas(
  baseRaw: unknown,
  headRaw: unknown,
  fieldPath: string,
  baseActiveRefs: Set<string>,
  headActiveRefs: Set<string>,
  baseActiveObjects: Set<object>,
  headActiveObjects: Set<object>,
  ctx: CompareContext,
  property = false,
): void {
  const location = `${ctx.method} ${ctx.path} request ${fieldPath}`;
  const prepared = prepareSchemaPair(
    baseRaw,
    headRaw,
    location,
    baseActiveRefs,
    headActiveRefs,
    baseActiveObjects,
    headActiveObjects,
    ctx,
  );
  if (!prepared.ok) {
    return;
  }

  const { baseSchema, headSchema, nextBaseObjects, nextHeadObjects } = prepared;
  if (property && (baseSchema.readOnly === true || headSchema.readOnly === true)) {
    return;
  }
  checkRequestEnumNarrowing(baseSchema, headSchema, fieldPath, ctx);

  if ((isObjectSchema(baseSchema) || isEmptyGenericSchema(baseSchema)) && isObjectSchema(headSchema)) {
    const baseProps = isPlainObject(baseSchema.properties) ? baseSchema.properties : {};
    const headProps = isPlainObject(headSchema.properties) ? headSchema.properties : {};
    const baseRequired = extractRequiredSet(baseSchema.required);
    const headRequired = extractRequiredSet(headSchema.required);

    for (const propName of headRequired) {
      const childFieldPath = formatFieldPath(fieldPath, propName);
      const childLocation = `${ctx.method} ${ctx.path} request ${childFieldPath}`;
      const headRequiresField = requirementApplies(
        headRequired, headProps, propName, childLocation, "readOnly", "head", prepared.headActiveRefs, ctx,
      );
      if (headRequiresField !== true) {
        continue;
      }
      const baseRequiresField = requirementApplies(
        baseRequired, baseProps, propName, childLocation, "readOnly", "base", prepared.baseActiveRefs, ctx,
      );
      if (baseRequiresField === false) {
        ctx.findings.push({
          rule: "REQUEST_FIELD_BECAME_REQUIRED",
          method: ctx.method,
          path: ctx.path,
          field: childFieldPath,
          message: `Existing clients can omit ${propName} in the baseline, but the candidate requires it.`,
        });
      }
    }

    for (const propName of Object.keys(baseProps)) {
      if (Object.hasOwn(headProps, propName)) {
        compareRequestSchemas(
          baseProps[propName],
          headProps[propName],
          formatFieldPath(fieldPath, propName),
          prepared.baseActiveRefs,
          prepared.headActiveRefs,
          nextBaseObjects,
          nextHeadObjects,
          ctx,
          true,
        );
      }
    }
  }

  if (
    (isArraySchema(baseSchema) || isEmptyGenericSchema(baseSchema)) &&
    isArraySchema(headSchema) &&
    headSchema.items !== undefined
  ) {
    compareRequestSchemas(
      baseSchema.items === undefined ? {} : baseSchema.items,
      headSchema.items,
      `${fieldPath}[*]`,
      prepared.baseActiveRefs,
      prepared.headActiveRefs,
      nextBaseObjects,
      nextHeadObjects,
      ctx,
    );
  }
}

function compareResponseSchemas(
  baseRaw: unknown,
  headRaw: unknown,
  statusCode: string,
  fieldPath: string,
  baseActiveRefs: Set<string>,
  headActiveRefs: Set<string>,
  baseActiveObjects: Set<object>,
  headActiveObjects: Set<object>,
  ctx: CompareContext,
  property = false,
): void {
  const prepared = prepareSchemaPair(
    baseRaw,
    headRaw,
    `${ctx.method} ${ctx.path} response ${statusCode} ${fieldPath}`,
    baseActiveRefs,
    headActiveRefs,
    baseActiveObjects,
    headActiveObjects,
    ctx,
  );
  if (!prepared.ok) {
    return;
  }

  const { baseSchema, headSchema, nextBaseObjects, nextHeadObjects } = prepared;
  if (property && (baseSchema.writeOnly === true || headSchema.writeOnly === true)) {
    return;
  }

  if (
    isObjectSchema(baseSchema) &&
    (isObjectSchema(headSchema) || isEmptyGenericSchema(headSchema))
  ) {
    const baseProps = isPlainObject(baseSchema.properties) ? baseSchema.properties : {};
    const headProps = isPlainObject(headSchema.properties) ? headSchema.properties : {};
    const baseRequired = extractRequiredSet(baseSchema.required);
    const headRequired = extractRequiredSet(headSchema.required);

    for (const propName of baseRequired) {
      const childFieldPath = formatFieldPath(fieldPath, propName);
      const childLocation = `${ctx.method} ${ctx.path} response ${statusCode} ${childFieldPath}`;
      const baseRequiresField = requirementApplies(
        baseRequired, baseProps, propName, childLocation, "writeOnly", "base", prepared.baseActiveRefs, ctx,
      );
      if (baseRequiresField !== true) {
        continue;
      }
      const headRequiresField = requirementApplies(
        headRequired, headProps, propName, childLocation, "writeOnly", "head", prepared.headActiveRefs, ctx,
      );
      if (headRequiresField !== false) {
        continue;
      }
      const inHeadProps = Object.hasOwn(headProps, propName);

      if (!inHeadProps) {
        ctx.findings.push({
          rule: "RESPONSE_REQUIRED_FIELD_REMOVED",
          method: ctx.method,
          path: ctx.path,
          field: childFieldPath,
          statusCode,
          message: `Existing clients expect ${propName} to be required in the ${statusCode} JSON response, but the candidate removed it.`,
        });
      } else {
        ctx.findings.push({
          rule: "RESPONSE_REQUIRED_FIELD_BECAME_OPTIONAL",
          method: ctx.method,
          path: ctx.path,
          field: childFieldPath,
          statusCode,
          message: headRequired.has(propName)
            ? `Existing clients expect ${propName} to be required in the ${statusCode} JSON response, but the candidate made it write-only.`
            : `Existing clients expect ${propName} to be required in the ${statusCode} JSON response, but the candidate made it optional.`,
        });
      }
    }

    for (const propName of Object.keys(baseProps)) {
      if (Object.hasOwn(headProps, propName)) {
        compareResponseSchemas(
          baseProps[propName],
          headProps[propName],
          statusCode,
          formatFieldPath(fieldPath, propName),
          prepared.baseActiveRefs,
          prepared.headActiveRefs,
          nextBaseObjects,
          nextHeadObjects,
          ctx,
          true,
        );
      }
    }
  }

  if (
    isArraySchema(baseSchema) &&
    (isArraySchema(headSchema) || isEmptyGenericSchema(headSchema)) &&
    baseSchema.items !== undefined
  ) {
    compareResponseSchemas(
      baseSchema.items,
      headSchema.items === undefined ? {} : headSchema.items,
      statusCode,
      `${fieldPath}[*]`,
      prepared.baseActiveRefs,
      prepared.headActiveRefs,
      nextBaseObjects,
      nextHeadObjects,
      ctx,
    );
  }
}

function inspectRequestBody(
  baseOp: PlainObject,
  headOp: PlainObject,
  ctx: CompareContext,
): void {
  const location = `${ctx.method} ${ctx.path} requestBody`;

  let baseReqBody: PlainObject | undefined;
  let baseActiveRefs = new Set<string>();
  if (baseOp.requestBody !== undefined) {
    const resolved = resolveLocalRef(ctx.baseRoot, baseOp.requestBody, {
      side: "base",
      method: ctx.method,
      path: ctx.path,
      location,
      activeRefs: new Set(),
    });
    if (!resolved.ok) {
      ctx.diagnostics.push(resolved.diagnostic);
      return;
    }
    baseReqBody = resolved.value;
    baseActiveRefs = resolved.activeRefs;
  }

  let headReqBody: PlainObject | undefined;
  let headActiveRefs = new Set<string>();
  if (headOp.requestBody !== undefined) {
    const resolved = resolveLocalRef(ctx.headRoot, headOp.requestBody, {
      side: "head",
      method: ctx.method,
      path: ctx.path,
      location,
      activeRefs: new Set(),
    });
    if (!resolved.ok) {
      ctx.diagnostics.push(resolved.diagnostic);
      return;
    }
    headReqBody = resolved.value;
    headActiveRefs = resolved.activeRefs;
  }

  if (!headReqBody) {
    return;
  }

  const baseJsonEntries = baseReqBody
    ? extractJsonMediaEntries(
        baseReqBody.content,
        "base",
        ctx.method,
        ctx.path,
        location,
        ctx.diagnostics,
      )
    : [];
  const headJsonEntries = extractJsonMediaEntries(
    headReqBody.content,
    "head",
    ctx.method,
    ctx.path,
    location,
    ctx.diagnostics,
  );

  if (!baseJsonEntries || !headJsonEntries) {
    return;
  }

  const baseWasRequired = baseReqBody?.required === true;
  const headIsRequired = headReqBody.required === true;

  if (headJsonEntries.length > 0 && headIsRequired) {
    const jsonOnly = isPlainObject(headReqBody.content) &&
      Object.keys(headReqBody.content).every(isJsonMediaType);
    if (baseJsonEntries.length === 0 && jsonOnly) {
      ctx.findings.push({
        rule: "REQUEST_BODY_BECAME_REQUIRED",
        method: ctx.method,
        path: ctx.path,
        field: "$",
        message:
          "Existing clients do not send a JSON request body in the baseline, but the candidate requires a JSON request body.",
      });
    } else if (!baseWasRequired) {
      ctx.findings.push({
        rule: "REQUEST_BODY_BECAME_REQUIRED",
        method: ctx.method,
        path: ctx.path,
        field: "$",
        message: `Existing clients can omit the ${jsonOnly ? "JSON " : ""}request body in the baseline, but the candidate requires it.`,
      });
    }
  }

  for (const pair of matchJsonMediaPairs(baseJsonEntries, headJsonEntries)) {
    const { schema: baseSchema = {} } = pair.base.mediaObject;
    const { schema: headSchema } = pair.head.mediaObject;
    if (headSchema !== undefined) {
      compareRequestSchemas(
        baseSchema,
        headSchema,
        "$",
        baseActiveRefs,
        headActiveRefs,
        new Set(),
        new Set(),
        ctx,
      );
    }
  }
}

function inspectResponses(
  baseResponses: PlainObject | undefined,
  headResponses: PlainObject | undefined,
  ctx: CompareContext,
): void {
  if (!baseResponses || !headResponses) {
    return;
  }

  for (const { statusCode, baseKey, headKey } of matchSuccessResponses(baseResponses, headResponses)) {
    const location = `${ctx.method} ${ctx.path} response ${statusCode}`;
    const baseResolved = resolveLocalRef(ctx.baseRoot, baseResponses[baseKey], {
      side: "base",
      method: ctx.method,
      path: ctx.path,
      location,
      activeRefs: new Set(),
    });
    if (!baseResolved.ok) {
      ctx.diagnostics.push(baseResolved.diagnostic);
      continue;
    }

    const headResolved = resolveLocalRef(ctx.headRoot, headResponses[headKey], {
      side: "head",
      method: ctx.method,
      path: ctx.path,
      location,
      activeRefs: new Set(),
    });
    if (!headResolved.ok) {
      ctx.diagnostics.push(headResolved.diagnostic);
      continue;
    }

    const baseJsonEntries = extractJsonMediaEntries(
      baseResolved.value.content,
      "base",
      ctx.method,
      ctx.path,
      location,
      ctx.diagnostics,
    );
    const headJsonEntries = extractJsonMediaEntries(
      headResolved.value.content,
      "head",
      ctx.method,
      ctx.path,
      location,
      ctx.diagnostics,
    );

    if (!baseJsonEntries || !headJsonEntries) {
      continue;
    }

    for (const pair of matchJsonMediaPairs(baseJsonEntries, headJsonEntries)) {
      const { schema: baseSchema } = pair.base.mediaObject;
      const { schema: headSchema = {} } = pair.head.mediaObject;
      if (baseSchema !== undefined) {
        compareResponseSchemas(
          baseSchema,
          headSchema,
          statusCode,
          "$",
          baseResolved.activeRefs,
          headResolved.activeRefs,
          new Set(),
          new Set(),
          ctx,
        );
      }
    }
  }
}

/**
 * Compares a baseline OpenAPI 3.0 spec against a candidate OpenAPI 3.0 spec
 * and reports breaking changes along with any completeness diagnostics.
 */
export function compareSpecs(baseSource: SpecSource, headSource: SpecSource): ComparisonResult {
  const diagnostics: Diagnostic[] = [];
  const findings: Finding[] = [];

  const parsedBase = parseOpenApiSpec(baseSource.content, baseSource.sourceLabel, "base");
  const parsedHead = parseOpenApiSpec(headSource.content, headSource.sourceLabel, "head");
  diagnostics.push(...parsedBase.diagnostics, ...parsedHead.diagnostics);

  if (!parsedBase.document || !parsedHead.document) {
    return {
      status: "incomplete",
      findings: [],
      diagnostics: sortDiagnostics(diagnostics),
    };
  }

  const baseRoot = parsedBase.document;
  const headRoot = parsedHead.document;

  const baseExtracted = extractOperations(baseRoot, "base", diagnostics);
  const headExtracted = extractOperations(headRoot, "head", diagnostics);

  const sortedBaseKeys = [...baseExtracted.operations.keys()].sort(compareStrings);

  for (const opKey of sortedBaseKeys) {
    const baseEntry = baseExtracted.operations.get(opKey)!;
    const headEntry = headExtracted.operations.get(opKey);

    if (!headEntry) {
      if (!headExtracted.unresolvedPaths.has(baseEntry.path)) {
        findings.push({
          rule: "OPERATION_REMOVED",
          method: baseEntry.method,
          path: baseEntry.path,
          message: `Existing clients call ${baseEntry.method} ${baseEntry.path} in the baseline, but the candidate removed this operation.`,
        });
      }
      continue;
    }

    const ctx: CompareContext = {
      baseRoot,
      headRoot,
      method: baseEntry.method,
      path: baseEntry.path,
      findings,
      diagnostics,
    };

    inspectRequestBody(baseEntry.operation, headEntry.operation, ctx);
    inspectResponses(baseEntry.responses, headEntry.responses, ctx);
  }

  const sortedFindings = sortFindings(findings);
  const sortedDiagnostics = sortDiagnostics(diagnostics);

  const status =
    sortedDiagnostics.length > 0
      ? "incomplete"
      : sortedFindings.length > 0
        ? "breaking"
        : "pass";

  return {
    status,
    findings: sortedFindings,
    diagnostics: sortedDiagnostics,
  };
}
