import { parseDocument } from "yaml";
import type { Diagnostic } from "./types.js";

export type PlainObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ParsedSpecResult {
  document?: PlainObject;
  diagnostics: Diagnostic[];
}

const OPENAPI_30_VERSION_PATTERN = /^3\.0\.\d+$/;

/**
 * Parses an OpenAPI 3.0 document from YAML or JSON text and validates
 * the top-level structural requirements needed by the comparison engine.
 */
export function parseOpenApiSpec(
  content: string,
  sourceLabel: string,
  side: "base" | "head",
): ParsedSpecResult {
  if (content.trim().length === 0) {
    return {
      diagnostics: [
        {
          code: "PARSE_ERROR",
          side,
          location: sourceLabel,
          message: `The ${side} specification at "${sourceLabel}" is empty.`,
        },
      ],
    };
  }

  let doc;
  try {
    doc = parseDocument(content, { uniqueKeys: true, prettyErrors: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      diagnostics: [
        {
          code: "PARSE_ERROR",
          side,
          location: sourceLabel,
          message: `Failed to parse ${side} specification "${sourceLabel}": ${message}`,
        },
      ],
    };
  }

  if (doc.errors.length > 0) {
    const firstError = doc.errors[0]!;
    const pos = firstError.linePos?.[0];
    const lineSuffix = pos ? ` (line ${pos.line}, column ${pos.col})` : "";
    return {
      diagnostics: [
        {
          code: "PARSE_ERROR",
          side,
          location: sourceLabel,
          message: `Malformed YAML/JSON in ${side} specification "${sourceLabel}"${lineSuffix}: ${firstError.message}`,
        },
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = doc.toJS();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      diagnostics: [
        {
          code: "PARSE_ERROR",
          side,
          location: sourceLabel,
          message: `Failed to evaluate ${side} specification "${sourceLabel}": ${message}`,
        },
      ],
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      diagnostics: [
        {
          code: "INVALID_SPEC",
          side,
          location: sourceLabel,
          message: `The ${side} specification "${sourceLabel}" must have a YAML/JSON object at the root.`,
        },
      ],
    };
  }

  if (typeof parsed.openapi !== "string") {
    const swaggerVersion = typeof parsed.swagger === "string" ? parsed.swagger : undefined;
    const versionHint = swaggerVersion
      ? ` Found "swagger: ${swaggerVersion}" instead.`
      : "";
    return {
      diagnostics: [
        {
          code: swaggerVersion ? "UNSUPPORTED_OPENAPI_VERSION" : "INVALID_SPEC",
          side,
          location: `${sourceLabel}#/openapi`,
          message: `Missing or non-string "openapi" version field in ${side} specification.${versionHint} ContractCheck supports OpenAPI 3.0.x.`,
        },
      ],
    };
  }

  if (!OPENAPI_30_VERSION_PATTERN.test(parsed.openapi)) {
    return {
      diagnostics: [
        {
          code: "UNSUPPORTED_OPENAPI_VERSION",
          side,
          location: `${sourceLabel}#/openapi`,
          message: `Unsupported OpenAPI version "${parsed.openapi}" in ${side} specification; ContractCheck supports OpenAPI 3.0.x.`,
        },
      ],
    };
  }

  if (!isPlainObject(parsed.paths)) {
    return {
      diagnostics: [
        {
          code: "INVALID_SPEC",
          side,
          location: `${sourceLabel}#/paths`,
          message: `Missing or invalid "paths" object in ${side} specification.`,
        },
      ],
    };
  }

  if (parsed.components !== undefined && !isPlainObject(parsed.components)) {
    return {
      diagnostics: [
        {
          code: "INVALID_SPEC",
          side,
          location: `${sourceLabel}#/components`,
          message: `Invalid "components" section in ${side} specification: expected an object.`,
        },
      ],
    };
  }

  return {
    document: parsed,
    diagnostics: [],
  };
}
