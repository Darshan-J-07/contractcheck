# ContractCheck

ContractCheck compares two OpenAPI 3.0 specifications (YAML or JSON) and flags changes that break existing API clients. It runs locally as a Node.js CLI and automatically in GitHub Actions as a read-only pull-request compatibility check.

## Requirements

- Node.js `>= 20.0.0`
- npm

## Installation & Build

### From a GitHub Release tarball (`.tgz`)

Download [`contractcheck-0.1.1.tgz`](https://github.com/Darshan-J-07/contractcheck/releases/download/v0.1.1/contractcheck-0.1.1.tgz) from Releases and install it locally or globally:

```bash
npm install -g ./contractcheck-0.1.1.tgz
contractcheck --help
```

Or install into a project without global installation:

```bash
npm install --no-save ./contractcheck-0.1.1.tgz
npx contractcheck --help
```

### From a fresh source checkout

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## Usage & Demo

The demo fixtures model `POST /orders` using a referenced `CreateOrder` request schema with `additionalProperties: false`:

- [examples/base.yaml](examples/base.yaml): requires `productId` and `quantity`.
- [examples/breaking.yaml](examples/breaking.yaml): adds `currency` as required.
- [examples/safe.yaml](examples/safe.yaml): adds `currency` as optional.

### Failing (breaking) demo — text output (exit `1`)

```bash
node dist/cli.js compare --base examples/base.yaml --head examples/breaking.yaml --format text
```

Sample output:

```markdown
## ContractCheck: BREAKING

Found 1 breaking change.

### Findings (1)
- [REQUEST_FIELD_BECAME_REQUIRED] POST /orders → $.currency
  Existing clients can omit currency in the baseline, but the candidate requires it.
```

### Passing (compatible) demo — JSON output (exit `0`)

```bash
node dist/cli.js compare --base examples/base.yaml --head examples/safe.yaml --format json
```

Sample output:

```json
{
  "status": "pass",
  "findings": [],
  "diagnostics": []
}
```

### Breaking demo — JSON output (exit `1`)

```bash
node dist/cli.js compare --base examples/base.yaml --head examples/breaking.yaml --format json
```

Sample output:

```json
{
  "status": "breaking",
  "findings": [
    {
      "rule": "REQUEST_FIELD_BECAME_REQUIRED",
      "method": "POST",
      "path": "/orders",
      "field": "$.currency",
      "message": "Existing clients can omit currency in the baseline, but the candidate requires it."
    }
  ],
  "diagnostics": []
}
```

If installed globally or via `npx`, replace `node dist/cli.js` with `contractcheck`:

```bash
contractcheck compare --base examples/base.yaml --head examples/breaking.yaml --format text
```

## Exit Codes

| Exit Code | Status | Meaning |
| --- | --- | --- |
| `0` | `pass` | Comparison completed with zero breaking changes. |
| `1` | `breaking` | Comparison completed with one or more breaking changes. |
| `2` | `incomplete` | Invalid CLI usage, unreadable file, malformed YAML/JSON, unsupported OpenAPI version, or an incomplete check (unresolved/external/recursive `$ref` or unsupported schema composition). Any findings already identified are still included. |

`status` in JSON output is always `"pass"`, `"breaking"`, or `"incomplete"`, and both `findings` and `diagnostics` are sorted deterministically.

## Supported Checks

ContractCheck matches operations by HTTP method and path, and flags six breaking-change rule codes across four categories:

1. **Removed operations**
   - `OPERATION_REMOVED`: An existing `(method, path)` in the baseline was removed in the candidate. Adding new operations is compatible.
2. **Newly required JSON request body or fields**
   - `REQUEST_BODY_BECAME_REQUIRED`: A JSON request body changed from optional/absent to `required: true`.
   - `REQUEST_FIELD_BECAME_REQUIRED`: A field became required on an existing request object (including shared nested objects and array item objects). Adding an optional field—or adding a new optional nested object with required children—is compatible.
3. **Narrowed request string enums**
   - `REQUEST_ENUM_VALUES_REMOVED`: An existing request field's string `enum` dropped one or more allowed values (removed values are listed explicitly). Adding new enum values or removing the `enum` restriction is compatible.
4. **Lost required fields in successful (`2xx`) JSON responses**
   - `RESPONSE_REQUIRED_FIELD_REMOVED`: A previously required response field was removed from a matching `2xx` JSON response (including nested objects and array items).
   - `RESPONSE_REQUIRED_FIELD_BECAME_OPTIONAL`: A previously required response field is still declared but is no longer required in responses. Removing an optional response field is compatible.

Required-field checks apply OpenAPI's `readOnly` and `writeOnly` rules. Explicit response codes take precedence over `2XX` range entries.

## Limitations

- **OpenAPI version:** Supports OpenAPI `3.0.x` in YAML or JSON. Swagger `2.0` and OpenAPI `3.1+` are rejected with exit `2` (`UNSUPPORTED_OPENAPI_VERSION`).
- **References:** Resolves local JSON Pointer references (`#/components/...`) with RFC 6901 `~1`/`~0` escaping. External `$ref` targets (files or URLs), unresolved `$ref`s, and recursive `$ref` / circular YAML alias cycles produce `incomplete` diagnostics (`exit 2`) with exact locations rather than guessing.
- **Schema composition:** `allOf`, `oneOf`, `anyOf`, and `not` are not flattened; encountering them on an inspected schema marks the comparison `incomplete` (`exit 2`).
- **Scope:** Checks HTTP operations, JSON request bodies, and matching `2xx` JSON responses. Query/path/header/cookie parameters, non-JSON media types, changes to supported status codes or media types, and primitive type changes (other than narrowing/changing a string enum) are out of scope. ContractCheck checks the structure it needs for comparison. Use an OpenAPI validator for full schema validation.

## Using ContractCheck in a Pull Request

The repository includes two GitHub Actions workflows, both using minimal read-only permissions (`permissions: contents: read`) and requiring no repository secrets:

1. **[.github/workflows/ci.yml](.github/workflows/ci.yml)** — Runs `npm ci`, `npm run typecheck`, `npm run build`, `npm test`, and packaged `.tgz` bin smoke tests on `ubuntu-latest` and `windows-latest` across Node `20`, `22`, and `24` on pushes to `main` and pull requests.
2. **[.github/workflows/contractcheck.yml](.github/workflows/contractcheck.yml)** — Pull-request OpenAPI compatibility gate:
   - Extracts the baseline spec from the first parent of GitHub's PR merge commit and the candidate spec from the merge commit. This checks the result of merging even when the PR branch is behind the target branch.
   - Defaults to `examples/base.yaml`; set the `CONTRACTCHECK_SPEC_PATH` repository variable (**Settings → Secrets and variables → Actions → Variables**) to target another OpenAPI file (e.g. `api/openapi.yaml`) without editing the workflow.
   - Reports the exact commit SHA and file path if the spec is missing from either snapshot (`exit 2`).
   - Writes the Markdown report to `$GITHUB_STEP_SUMMARY` and preserves the CLI exit code (`0`, `1`, or `2`).

### Making the PR Check Required for Merging

1. Run at least one pull request so GitHub registers the check name **`OpenAPI Compatibility Check`**.
2. In **Settings → Rules → Rulesets** (or **Settings → Branches → Branch protection rules**), enable **Require status checks to pass** and add **`OpenAPI Compatibility Check`**.
