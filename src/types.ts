export type ComparisonStatus = "pass" | "breaking" | "incomplete";

export type RuleCode =
  | "OPERATION_REMOVED"
  | "REQUEST_BODY_BECAME_REQUIRED"
  | "REQUEST_FIELD_BECAME_REQUIRED"
  | "REQUEST_ENUM_VALUES_REMOVED"
  | "RESPONSE_REQUIRED_FIELD_REMOVED"
  | "RESPONSE_REQUIRED_FIELD_BECAME_OPTIONAL";

export type DiagnosticCode =
  | "CLI_USAGE_ERROR"
  | "FILE_READ_ERROR"
  | "PARSE_ERROR"
  | "INVALID_SPEC"
  | "UNSUPPORTED_OPENAPI_VERSION"
  | "UNRESOLVED_REF"
  | "EXTERNAL_REF"
  | "RECURSIVE_REF"
  | "UNSUPPORTED_SCHEMA_COMPOSITION";

export interface Finding {
  rule: RuleCode;
  method: string;
  path: string;
  field?: string;
  statusCode?: string;
  removedValues?: string[];
  message: string;
}

export interface Diagnostic {
  code: DiagnosticCode;
  side?: "base" | "head";
  method?: string;
  path?: string;
  location: string;
  ref?: string;
  keyword?: string;
  message: string;
}

export interface ComparisonResult {
  status: ComparisonStatus;
  findings: Finding[];
  diagnostics: Diagnostic[];
}

export interface SpecSource {
  content: string;
  sourceLabel: string;
}

export type OutputFormat = "text" | "json";
