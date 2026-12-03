# Verification Report

Checks below were executed locally from the repository root on Windows (Node.js `v25.8.0`, npm `11.11.0`, Git `2.53.0.windows.2`, Git Bash).

## Commands Executed and Observed Results

### 1. Clean Install, Typecheck, and Build

```text
npm ci             -> exit 0
npm run typecheck  -> exit 0
npm run build      -> exit 0
```

### 2. Automated Test Suite

```text
npm test           -> exit 0 (20 passed, 0 failed, 0 skipped)
```

Coverage verified by the passing suite:
- Demo `breaking.yaml` text & JSON CLI runs (`POST /orders → $.currency`, exit `1`)
- Demo `safe.yaml` JSON CLI run (`status: "pass"`, exit `0`)
- CLI exit code `2` on missing files, invalid flags, and incomplete comparisons preserving already identified findings
- CLI file paths containing spaces and pure JSON OpenAPI specs
- Identical YAML and cross-format YAML/JSON comparison
- All 6 breaking-change rules across 4 categories and their compatible counterparts:
  - `OPERATION_REMOVED`
  - `REQUEST_BODY_BECAME_REQUIRED`, `REQUEST_FIELD_BECAME_REQUIRED` (including nested objects, array items, and ignoring newly introduced optional objects/bodies with required children)
  - `REQUEST_ENUM_VALUES_REMOVED`
  - `RESPONSE_REQUIRED_FIELD_REMOVED`, `RESPONSE_REQUIRED_FIELD_BECAME_OPTIONAL`
- Local `#/...` JSON Pointer `$ref` resolution, `~1`/`~0` escaping, diamond `$ref` reuse, unresolved/external/mutual-cycle `$ref`s, circular/excessive YAML aliases, and `allOf`/`oneOf`/`anyOf`/`not` composition diagnostics
- Malformed YAML/JSON, missing `paths`, and unsupported OpenAPI versions (`2.0`, `3.1.0`)
- Deterministic sorting and parseable JSON output
- GitHub Actions API compatibility workflow structure and local git base/head commit extraction (`exit 1`, `exit 0`, `exit 2`)

### 3. Demo & Packaging Verification

- `node dist/cli.js compare --base examples/base.yaml --head examples/breaking.yaml --format text` -> exit `1` (`REQUEST_FIELD_BECAME_REQUIRED`, `POST /orders → $.currency`)
- `node dist/cli.js compare --base examples/base.yaml --head examples/safe.yaml --format json` -> exit `0` (`status: "pass"`)
- `npm pack --dry-run` -> `contractcheck-0.1.0.tgz` (23 files: `dist/*`, `README.md`, `package.json`)
- Installed `contractcheck-0.1.0.tgz` in an empty temporary directory outside the project and executed the installed `contractcheck` binary against both demos (`exit 1` breaking, `exit 0` safe, `exit 0` `--help`)
