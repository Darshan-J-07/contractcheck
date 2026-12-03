import type { ComparisonResult, Diagnostic, Finding } from "./types.js";

function formatFindingTarget(finding: Finding): string {
  const baseTarget = finding.statusCode
    ? `${finding.method} ${finding.path} (${finding.statusCode})`
    : `${finding.method} ${finding.path}`;

  if (finding.field) {
    return `${baseTarget} \u2192 ${finding.field}`;
  }
  return baseTarget;
}

function formatDiagnosticMeta(diagnostic: Diagnostic): string {
  const parts: string[] = [];
  if (diagnostic.side) {
    parts.push(diagnostic.side);
  }
  parts.push(`@ ${diagnostic.location}`);
  if (diagnostic.ref) {
    parts.push(`($ref: ${diagnostic.ref})`);
  } else if (diagnostic.keyword) {
    parts.push(`(keyword: ${diagnostic.keyword})`);
  }
  return parts.join(" ");
}

/**
 * Formats a comparison result as clean text/Markdown suitable for both
 * terminal output and GitHub Actions job summaries.
 */
export function formatTextResult(result: ComparisonResult): string {
  const lines: string[] = [];
  lines.push(`## ContractCheck: ${result.status.toUpperCase()}`);
  lines.push("");

  if (result.status === "pass") {
    lines.push("No breaking changes found.");
    return `${lines.join("\n")}\n`;
  }

  if (result.status === "breaking") {
    const count = result.findings.length;
    lines.push(`Found ${count} breaking ${count === 1 ? "change" : "changes"}.`);
  } else {
    const diagCount = result.diagnostics.length;
    const findingCount = result.findings.length;
    lines.push(
      `Comparison incomplete (${diagCount} ${diagCount === 1 ? "diagnostic" : "diagnostics"}, ${findingCount} ${findingCount === 1 ? "finding" : "findings"} identified).`,
    );
  }

  if (result.findings.length > 0) {
    lines.push("");
    lines.push(`### Findings (${result.findings.length})`);
    for (const finding of result.findings) {
      lines.push(`- [${finding.rule}] ${formatFindingTarget(finding)}`);
      lines.push(`  ${finding.message}`);
    }
  }

  if (result.diagnostics.length > 0) {
    lines.push("");
    lines.push(`### Diagnostics (${result.diagnostics.length})`);
    for (const diagnostic of result.diagnostics) {
      lines.push(`- [${diagnostic.code}] ${formatDiagnosticMeta(diagnostic)}`);
      lines.push(`  ${diagnostic.message}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Formats a comparison result as a single deterministic JSON object.
 */
export function formatJsonResult(result: ComparisonResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}
