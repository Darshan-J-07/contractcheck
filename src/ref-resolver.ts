import { isPlainObject, type PlainObject } from "./parser.js";
import type { Diagnostic } from "./types.js";

export interface RefContext {
  side: "base" | "head";
  method?: string;
  path?: string;
  location: string;
  activeRefs: Set<string>;
}

export type RefResolution =
  | {
      ok: true;
      value: PlainObject;
      activeRefs: Set<string>;
    }
  | {
      ok: false;
      diagnostic: Diagnostic;
    };

function resolveJsonPointer(root: PlainObject, pointer: string): unknown {
  const segments = pointer.slice(1).split("/");
  let current: unknown = root;

  for (const token of segments) {
    if (/~(?![01])/.test(token)) {
      return undefined;
    }
    const segment = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (isPlainObject(current)) {
      if (!Object.hasOwn(current, segment)) {
        return undefined;
      }
      current = current[segment];
    } else if (Array.isArray(current) && /^(0|[1-9]\d*)$/.test(segment)) {
      const index = Number(segment);
      if (index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
    } else {
      return undefined;
    }
  }

  return current;
}

/**
 * Resolves local JSON Pointer references (#/...) within an OpenAPI document.
 * Detects unresolved refs, external refs, and recursive ref cycles along the current path.
 */
export function resolveLocalRef(
  root: PlainObject,
  candidate: unknown,
  context: RefContext,
): RefResolution {
  if (!isPlainObject(candidate)) {
    return {
      ok: false,
      diagnostic: {
        code: "INVALID_SPEC",
        side: context.side,
        method: context.method,
        path: context.path,
        location: context.location,
        message: `Expected an object at ${context.location} in ${context.side} specification.`,
      },
    };
  }

  let current: PlainObject = candidate;
  const nextActiveRefs = new Set(context.activeRefs);

  while (Object.hasOwn(current, "$ref")) {
    const rawRef = current.$ref;
    if (typeof rawRef !== "string" || rawRef.trim().length === 0) {
      return {
        ok: false,
        diagnostic: {
          code: "UNRESOLVED_REF",
          side: context.side,
          method: context.method,
          path: context.path,
          location: context.location,
          message: `Invalid non-string $ref at ${context.location} in ${context.side} specification.`,
        },
      };
    }

    if (rawRef === "#") {
      return {
        ok: false,
        diagnostic: {
          code: "RECURSIVE_REF",
          side: context.side,
          method: context.method,
          path: context.path,
          location: context.location,
          ref: rawRef,
          message: `Recursive root $ref "#" at ${context.location} in ${context.side} specification prevents comparison.`,
        },
      };
    }

    let pointer: string | undefined;
    if (rawRef.startsWith("#")) {
      try {
        pointer = decodeURIComponent(rawRef.slice(1));
      } catch {
        return {
          ok: false,
          diagnostic: {
            code: "UNRESOLVED_REF",
            side: context.side,
            method: context.method,
            path: context.path,
            location: context.location,
            ref: rawRef,
            message: `Invalid percent-encoding in $ref "${rawRef}" at ${context.location} in ${context.side} specification.`,
          },
        };
      }
    }

    if (!pointer?.startsWith("/")) {
      return {
        ok: false,
        diagnostic: {
          code: "EXTERNAL_REF",
          side: context.side,
          method: context.method,
          path: context.path,
          location: context.location,
          ref: rawRef,
          message: `External or non-JSON-pointer $ref "${rawRef}" at ${context.location} in ${context.side} specification is not supported.`,
        },
      };
    }

    if (nextActiveRefs.has(rawRef)) {
      return {
        ok: false,
        diagnostic: {
          code: "RECURSIVE_REF",
          side: context.side,
          method: context.method,
          path: context.path,
          location: context.location,
          ref: rawRef,
          message: `Recursive $ref cycle involving "${rawRef}" at ${context.location} in ${context.side} specification prevents comparison.`,
        },
      };
    }

    const target = resolveJsonPointer(root, pointer);
    if (target === undefined) {
      return {
        ok: false,
        diagnostic: {
          code: "UNRESOLVED_REF",
          side: context.side,
          method: context.method,
          path: context.path,
          location: context.location,
          ref: rawRef,
          message: `Unresolved $ref "${rawRef}" at ${context.location} in ${context.side} specification.`,
        },
      };
    }

    if (!isPlainObject(target)) {
      return {
        ok: false,
        diagnostic: {
          code: "INVALID_SPEC",
          side: context.side,
          method: context.method,
          path: context.path,
          location: context.location,
          ref: rawRef,
          message: `Resolved $ref "${rawRef}" at ${context.location} in ${context.side} specification is not an object.`,
        },
      };
    }

    nextActiveRefs.add(rawRef);
    current = target;
  }

  return {
    ok: true,
    value: current,
    activeRefs: nextActiveRefs,
  };
}
