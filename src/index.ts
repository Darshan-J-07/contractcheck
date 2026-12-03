export { compareSpecs } from "./engine.js";
export { formatJsonResult, formatTextResult } from "./formatter.js";
export { parseOpenApiSpec } from "./parser.js";
export { resolveLocalRef } from "./ref-resolver.js";
export { getExitCode, runCli } from "./cli.js";
export type {
  ComparisonResult,
  ComparisonStatus,
  Diagnostic,
  DiagnosticCode,
  Finding,
  OutputFormat,
  RuleCode,
  SpecSource,
} from "./types.js";
