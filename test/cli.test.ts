import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "dist", "cli.js");

function runBuiltCli(args: string[]) {
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

test("demo breaking command exits 1 and flags POST /orders -> $.currency", () => {
  const result = runBuiltCli([
    "compare",
    "--base",
    "examples/base.yaml",
    "--head",
    "examples/breaking.yaml",
    "--format",
    "text",
  ]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /BREAKING/);
  assert.match(result.stdout, /REQUEST_FIELD_BECAME_REQUIRED/);
  assert.match(result.stdout, /POST \/orders \u2192 \$\.currency/);
});

test("demo safe command exits 0 and emits valid JSON with pass status", () => {
  const result = runBuiltCli([
    "compare",
    "--base",
    "examples/base.yaml",
    "--head",
    "examples/safe.yaml",
    "--format",
    "json",
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    status: string;
    findings: unknown[];
    diagnostics: unknown[];
  };
  assert.deepEqual(parsed, {
    status: "pass",
    findings: [],
    diagnostics: [],
  });
});

test("demo breaking command in JSON format matches expected finding contract", () => {
  const result = runBuiltCli([
    "compare",
    "--base",
    "examples/base.yaml",
    "--head",
    "examples/breaking.yaml",
    "--format",
    "json",
  ]);

  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout) as {
    status: string;
    findings: Array<Record<string, unknown>>;
    diagnostics: unknown[];
  };
  assert.equal(parsed.status, "breaking");
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.findings.length, 1);
  assert.deepEqual(parsed.findings[0], {
    rule: "REQUEST_FIELD_BECAME_REQUIRED",
    method: "POST",
    path: "/orders",
    field: "$.currency",
    message: "Existing clients can omit currency in the baseline, but the candidate requires it.",
  });
});

test("CLI exits 2 on missing files, malformed specs, unresolved refs with partial findings, and invalid flags", () => {
  const missingResult = runBuiltCli([
    "compare",
    "--base",
    "examples/does-not-exist.yaml",
    "--head",
    "examples/safe.yaml",
    "--format",
    "json",
  ]);
  assert.equal(missingResult.status, 2);
  const missingJson = JSON.parse(missingResult.stdout) as {
    status: string;
    findings: unknown[];
    diagnostics: Array<{ code: string }>;
  };
  assert.equal(missingJson.status, "incomplete");
  assert.equal(missingJson.diagnostics[0]?.code, "FILE_READ_ERROR");

  const tempDir = mkdtempSync(join(tmpdir(), "contractcheck-cli-"));
  try {
    const baseFile = join(tempDir, "base.yaml");
    const headFile = join(tempDir, "head.yaml");

    writeFileSync(
      baseFile,
      `openapi: 3.0.3
info:
  title: Partial
  version: 1.0.0
paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                broken:
                  $ref: "#/components/schemas/Missing"
      responses:
        "200":
          description: OK
`,
    );
    writeFileSync(
      headFile,
      `openapi: 3.0.3
info:
  title: Partial
  version: 1.0.0
paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [currency]
              properties:
                currency:
                  type: string
                broken:
                  type: string
      responses:
        "200":
          description: OK
`,
    );

    const incompleteResult = runBuiltCli([
      "compare",
      "--base",
      baseFile,
      "--head",
      headFile,
      "--format",
      "json",
    ]);
    assert.equal(incompleteResult.status, 2);
    const incompleteJson = JSON.parse(incompleteResult.stdout) as {
      status: string;
      findings: Array<{ rule: string; field: string }>;
      diagnostics: Array<{ code: string }>;
    };
    assert.equal(incompleteJson.status, "incomplete");
    assert.equal(incompleteJson.findings.length, 1);
    assert.equal(incompleteJson.findings[0]?.field, "$.currency");
    assert.equal(incompleteJson.diagnostics[0]?.code, "UNRESOLVED_REF");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  const badFormat = runBuiltCli([
    "compare",
    "--base",
    "examples/base.yaml",
    "--head",
    "examples/safe.yaml",
    "--format",
    "xml",
  ]);
  assert.equal(badFormat.status, 2);

  const helpResult = runBuiltCli(["--help"]);
  assert.equal(helpResult.status, 0);
  assert.match(helpResult.stdout, /Usage:/);
});

test("CLI handles file paths with spaces and pure JSON specs", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "contractcheck spaces "));
  try {
    const nestedDir = join(tempDir, "nested folder");
    mkdirSync(nestedDir, { recursive: true });

    const baseFile = join(nestedDir, "base spec.yaml");
    const safeFile = join(nestedDir, "safe spec.yaml");
    const breakingJson = join(nestedDir, "breaking spec.json");

    copyFileSync(join(REPO_ROOT, "examples", "base.yaml"), baseFile);
    copyFileSync(join(REPO_ROOT, "examples", "safe.yaml"), safeFile);
    writeFileSync(
      breakingJson,
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Orders API", version: "1.1.0" },
        paths: {
          "/orders": {
            post: {
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/CreateOrder" },
                  },
                },
              },
              responses: {
                "201": { description: "Created" },
              },
            },
          },
        },
        components: {
          schemas: {
            CreateOrder: {
              type: "object",
              additionalProperties: false,
              required: ["productId", "quantity", "currency"],
              properties: {
                productId: { type: "string" },
                quantity: { type: "integer" },
                currency: { type: "string" },
              },
            },
          },
        },
      }),
    );

    const safeResult = runBuiltCli([
      "compare",
      "--base",
      baseFile,
      "--head",
      safeFile,
      "--format",
      "json",
    ]);
    assert.equal(safeResult.status, 0);
    assert.equal((JSON.parse(safeResult.stdout) as { status: string }).status, "pass");

    const breakingResult = runBuiltCli([
      "compare",
      `--base=${baseFile}`,
      `--head=${breakingJson}`,
      "--format=text",
    ]);
    assert.equal(breakingResult.status, 1);
    assert.match(breakingResult.stdout, /POST \/orders \u2192 \$\.currency/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
