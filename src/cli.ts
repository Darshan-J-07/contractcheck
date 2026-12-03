#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compareSpecs } from "./engine.js";
import { formatJsonResult, formatTextResult } from "./formatter.js";
import type { ComparisonResult, Diagnostic, OutputFormat } from "./types.js";

interface ParsedArgs {
  help: boolean;
  basePath?: string;
  headPath?: string;
  format: OutputFormat;
  errorMessage?: string;
}

const USAGE_TEXT = [
  "Usage:",
  "  contractcheck compare --base <baseline-spec> --head <candidate-spec> [--format text|json]",
  "",
  "Exit codes:",
  "  0  Completed comparison with no breaking changes",
  "  1  Completed comparison with breaking changes",
  "  2  Invalid input or incomplete comparison",
].join("\n");

function parseCliArgs(argv: string[]): ParsedArgs {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return {
      help: true,
      format: "text",
    };
  }

  const [subcommand, ...rest] = argv;
  if (subcommand !== "compare") {
    return {
      help: false,
      format: "text",
      errorMessage: `Unknown command "${subcommand}". Expected "compare".`,
    };
  }

  let basePath: string | undefined;
  let headPath: string | undefined;
  let format: OutputFormat = "text";

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    let flag = token;
    let inlineValue: string | undefined;

    const eqIndex = token.indexOf("=");
    if (token.startsWith("--") && eqIndex !== -1) {
      flag = token.slice(0, eqIndex);
      inlineValue = token.slice(eqIndex + 1);
    }

    const consumeValue = (): string | undefined => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return undefined;
      }
      i += 1;
      return next;
    };

    if (flag === "--base") {
      const value = consumeValue();
      if (!value) {
        return { help: false, format, errorMessage: "Missing value for --base." };
      }
      basePath = value;
    } else if (flag === "--head") {
      const value = consumeValue();
      if (!value) {
        return { help: false, format, errorMessage: "Missing value for --head." };
      }
      headPath = value;
    } else if (flag === "--format") {
      const value = consumeValue();
      if (value !== "text" && value !== "json") {
        return {
          help: false,
          format: "text",
          errorMessage: `Invalid --format "${value ?? ""}". Expected "text" or "json".`,
        };
      }
      format = value;
    } else {
      return {
        help: false,
        format,
        errorMessage: `Unknown argument "${token}".`,
      };
    }
  }

  if (!basePath) {
    return { help: false, format, errorMessage: "Missing required --base option." };
  }
  if (!headPath) {
    return { help: false, format, errorMessage: "Missing required --head option." };
  }

  return {
    help: false,
    basePath,
    headPath,
    format,
  };
}

function readSpecFile(
  filePath: string,
  side: "base" | "head",
): { content?: string; diagnostic?: Diagnostic } {
  try {
    return { content: readFileSync(filePath, "utf8") };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      diagnostic: {
        code: "FILE_READ_ERROR",
        side,
        location: filePath,
        message: `Unable to read ${side} specification "${filePath}": ${message}`,
      },
    };
  }
}

export function getExitCode(result: ComparisonResult): number {
  if (result.status === "pass") {
    return 0;
  }
  if (result.status === "breaking") {
    return 1;
  }
  return 2;
}

export function runCli(argv: string[]): { stdout: string; stderr: string; exitCode: number } {
  const parsed = parseCliArgs(argv);

  if (parsed.help) {
    return {
      stdout: `${USAGE_TEXT}\n`,
      stderr: "",
      exitCode: 0,
    };
  }

  if (parsed.errorMessage) {
    const usageResult: ComparisonResult = {
      status: "incomplete",
      findings: [],
      diagnostics: [
        {
          code: "CLI_USAGE_ERROR",
          location: "cli",
          message: parsed.errorMessage,
        },
      ],
    };

    if (parsed.format === "json") {
      return {
        stdout: formatJsonResult(usageResult),
        stderr: "",
        exitCode: 2,
      };
    }

    return {
      stdout: "",
      stderr: `Error: ${parsed.errorMessage}\n\n${USAGE_TEXT}\n`,
      exitCode: 2,
    };
  }

  const baseRead = readSpecFile(parsed.basePath!, "base");
  const headRead = readSpecFile(parsed.headPath!, "head");

  if (baseRead.diagnostic || headRead.diagnostic) {
    const diagnostics: Diagnostic[] = [];
    if (baseRead.diagnostic) {
      diagnostics.push(baseRead.diagnostic);
    }
    if (headRead.diagnostic) {
      diagnostics.push(headRead.diagnostic);
    }

    const fileErrorResult: ComparisonResult = {
      status: "incomplete",
      findings: [],
      diagnostics,
    };

    return {
      stdout:
        parsed.format === "json"
          ? formatJsonResult(fileErrorResult)
          : formatTextResult(fileErrorResult),
      stderr: "",
      exitCode: 2,
    };
  }

  const result = compareSpecs(
    { content: baseRead.content!, sourceLabel: parsed.basePath! },
    { content: headRead.content!, sourceLabel: parsed.headPath! },
  );

  const output =
    parsed.format === "json" ? formatJsonResult(result) : formatTextResult(result);

  return {
    stdout: output,
    stderr: "",
    exitCode: getExitCode(result),
  };
}

// Run only when executed directly as the CLI entrypoint
function isDirectExecution(): boolean {
  if (typeof process === "undefined" || !Array.isArray(process.argv) || !process.argv[1]) {
    return false;
  }
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const { stdout, stderr, exitCode } = runCli(process.argv.slice(2));
  if (stdout) {
    process.stdout.write(stdout);
  }
  if (stderr) {
    process.stderr.write(stderr);
  }
  process.exitCode = exitCode;
}
