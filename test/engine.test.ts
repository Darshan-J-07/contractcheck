import assert from "node:assert/strict";
import test from "node:test";
import { compareSpecs, formatJsonResult } from "../src/index.js";

function yamlSpec(body: string): string {
  return `openapi: 3.0.3
info:
  title: Test API
  version: 1.0.0
${body}`;
}

function compareJsonSpecs(base: object, head: object) {
  const metadata = { openapi: "3.0.3", info: { title: "Test API", version: "1" } };
  return compareSpecs(
    { sourceLabel: "base.json", content: JSON.stringify({ ...metadata, ...base }) },
    { sourceLabel: "head.json", content: JSON.stringify({ ...metadata, ...head }) },
  );
}

function jsonContent(schema?: object) {
  return { "application/json": schema === undefined ? {} : { schema } };
}

test("applies required properties only in their OpenAPI request or response direction", () => {
  const makeSpec = (required: string[], idReadOnly: boolean, secretWriteOnly: boolean) => {
    const schema = {
      type: "object",
      ...(required.length ? { required } : {}),
      properties: {
        id: { $ref: "#/components/schemas/Id" },
        secret: { type: "string", writeOnly: secretWriteOnly },
      },
    };
    return {
      components: { schemas: { Id: { type: "string", readOnly: idReadOnly } } },
      paths: { "/items": { post: {
        requestBody: { content: jsonContent(schema) },
        responses: { "200": { description: "OK", content: jsonContent(schema) } },
      } } },
    };
  };

  const safe = compareJsonSpecs(makeSpec(["secret"], true, true), makeSpec(["id", "secret"], true, true));
  assert.equal(safe.status, "pass");
  const droppedSecret = compareJsonSpecs(makeSpec(["secret"], true, true), makeSpec([], true, true));
  assert.equal(droppedSecret.status, "pass");

  const breaking = compareJsonSpecs(makeSpec(["id", "secret"], true, false), makeSpec(["id", "secret"], false, true));
  assert.deepEqual(breaking.findings.map(({ rule, field }) => [rule, field]), [
    ["REQUEST_FIELD_BECAME_REQUIRED", "$.id"],
    ["RESPONSE_REQUIRED_FIELD_BECAME_OPTIONAL", "$.secret"],
  ]);

  const nestedSpec = (requestRequired: boolean, responseRequired: boolean) => {
    const nested = (direction: "readOnly" | "writeOnly", required: boolean) => ({
      type: "object", [direction]: true,
      properties: { token: { type: "string" } },
      ...(required ? { required: ["token"] } : {}),
    });
    return {
      paths: { "/items": { post: {
        requestBody: { content: jsonContent({
          type: "object", properties: { generated: nested("readOnly", requestRequired) },
        }) },
        responses: { "200": { description: "OK", content: jsonContent({
          type: "object", properties: { input: nested("writeOnly", responseRequired) },
        }) } },
      } } },
    };
  };
  assert.equal(compareJsonSpecs(nestedSpec(false, true), nestedSpec(true, false)).status, "pass");
});

test("checks required fields when a matching JSON media type gains or loses its schema", () => {
  const makeSpec = (request?: object, response?: object) => ({
    paths: { "/items": { post: {
      requestBody: { content: jsonContent(request) },
      responses: { "200": { description: "OK", content: jsonContent(response) } },
    } } },
  });
  const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
  const arraySchema = { type: "array", items: schema };
  for (const [shape, field] of [[schema, "$.id"], [arraySchema, "$[*].id"]] as const) {
    const observed = compareJsonSpecs(makeSpec(undefined, shape), makeSpec(shape));
    assert.deepEqual(observed.findings.map(({ rule, field }) => [rule, field]), [
      ["REQUEST_FIELD_BECAME_REQUIRED", field],
      ["RESPONSE_REQUIRED_FIELD_REMOVED", field],
    ]);
  }
  assert.equal(compareJsonSpecs(makeSpec(schema), makeSpec(undefined, schema)).status, "pass");
});

test("a required non-JSON body can gain a JSON alternative without requiring JSON", () => {
  const xml = { "application/xml": { schema: { type: "object" } } };
  const makeSpec = (required: boolean, content: object) => ({
    paths: { "/items": { post: {
      requestBody: { required, content },
      responses: { "204": { description: "OK" } },
    } } },
  });
  const mixed = makeSpec(true, { ...xml, ...jsonContent() });
  assert.equal(compareJsonSpecs(makeSpec(true, xml), mixed).status, "pass");
  assert.equal(compareJsonSpecs(makeSpec(false, xml), mixed).status, "breaking");
});

test("compares effective 2xx response schemas with explicit status codes taking precedence", () => {
  const response = (required: boolean) => ({ description: "OK", content: jsonContent({
    type: "object", properties: { id: { type: "string" } }, ...(required ? { required: ["id"] } : {}),
  }) });
  const makeSpec = (responses: object) => ({ paths: { "/items": { get: { responses } } } });

  for (const [base, head] of [
    [{ "2XX": response(true) }, { "2XX": response(true), "200": response(false) }],
    [{ "2XX": response(true), "200": response(true) }, { "2XX": response(false), "201": response(true) }],
  ] as const) {
    const result = compareJsonSpecs(makeSpec(base), makeSpec(head));
    assert.equal(result.status, "breaking");
    assert.deepEqual(result.findings.filter((f) => f.statusCode !== "2XX").map((f) => f.statusCode), ["200"]);
  }

  const safe = compareJsonSpecs(
    makeSpec({ "2XX": response(true), "200": response(false) }),
    makeSpec({ "2XX": response(true), "200": response(false) }),
  );
  assert.equal(safe.status, "pass");
});

test("ignores Paths extensions and resolves percent-encoded local JSON Pointers", () => {
  const makeSpec = (required: boolean, extension: unknown) => ({
    components: { schemas: { Item: {
      type: "object", properties: { id: { type: "string" } }, ...(required ? { required: ["id"] } : {}),
    } } },
    paths: {
      "x-routing-configuration": extension,
      "/items": { post: {
        requestBody: { content: jsonContent({ $ref: "#%2Fcomponents%2Fschemas%2FItem" }) },
        responses: { "204": { description: "OK" } },
      } },
    },
  });
  const result = compareJsonSpecs(makeSpec(false, { get: { responses: {} } }), makeSpec(true, ["public"]));
  assert.equal(result.status, "breaking");
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.findings.map(({ rule, path, field }) => [rule, path, field]), [
    ["REQUEST_FIELD_BECAME_REQUIRED", "/items", "$.id"],
  ]);
});

test("reports a missing required operation responses object as an incomplete comparison", () => {
  const base = { paths: { "/items": { get: { responses: { "204": { description: "OK" } } } } } };
  const result = compareJsonSpecs(base, { paths: { "/items": { get: { summary: "List items" } } } });
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.diagnostics.map(({ code, side, location }) => [code, side, location]), [
    ["INVALID_SPEC", "head", "GET /items responses"],
  ]);
});

test("identical YAML and cross-format JSON specs pass with zero findings", () => {
  const baseYaml = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreateOrder"
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema:
                type: object
                required: [id]
                properties:
                  id:
                    type: string
components:
  schemas:
    CreateOrder:
      type: object
      additionalProperties: false
      required: [productId, quantity]
      properties:
        productId:
          type: string
        quantity:
          type: integer`);

  const headJson = JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Test API", version: "1.0.0" },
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
            "201": {
              description: "Created",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id"],
                    properties: { id: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        CreateOrder: {
          type: "object",
          additionalProperties: false,
          required: ["productId", "quantity"],
          properties: {
            productId: { type: "string" },
            quantity: { type: "integer" },
          },
        },
      },
    },
  });

  const result = compareSpecs(
    { content: baseYaml, sourceLabel: "base.yaml" },
    { content: headJson, sourceLabel: "head.json" },
  );

  assert.equal(result.status, "pass");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.diagnostics, []);
});

test("Rule 1: detects removed operation while ignoring newly added operations", () => {
  const base = yamlSpec(`paths:
  /orders:
    get:
      responses:
        "200":
          description: OK
    post:
      responses:
        "201":
          description: Created
  /orders/{id}:
    delete:
      responses:
        "204":
          description: Deleted`);

  const head = yamlSpec(`paths:
  /orders:
    post:
      responses:
        "201":
          description: Created
  /health:
    get:
      responses:
        "200":
          description: OK`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "breaking");
  assert.equal(result.diagnostics.length, 0);
  assert.deepEqual(
    result.findings.map((f) => ({ rule: f.rule, method: f.method, path: f.path })),
    [
      { rule: "OPERATION_REMOVED", method: "GET", path: "/orders" },
      { rule: "OPERATION_REMOVED", method: "DELETE", path: "/orders/{id}" },
    ],
  );
});

test("Rule 2: detects request body becoming required and nested request fields becoming required", () => {
  const base = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: false
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreateOrder"
      responses:
        "201":
          description: Created
  /ping:
    post:
      responses:
        "200":
          description: OK
components:
  schemas:
    CreateOrder:
      type: object
      required: [productId]
      properties:
        productId:
          type: string
        customer:
          $ref: "#/components/schemas/Customer"
        items:
          type: array
          items:
            type: object
            properties:
              sku:
                type: string
    Customer:
      type: object
      properties:
        email:
          type: string
        address:
          type: object
          properties:
            postalCode:
              type: string`);

  const head = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreateOrder"
      responses:
        "201":
          description: Created
  /ping:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [nonce]
              properties:
                nonce:
                  type: string
      responses:
        "200":
          description: OK
components:
  schemas:
    CreateOrder:
      type: object
      required: [productId, currency]
      properties:
        productId:
          type: string
        currency:
          type: string
        customer:
          $ref: "#/components/schemas/Customer"
        items:
          type: array
          items:
            type: object
            required: [sku]
            properties:
              sku:
                type: string
    Customer:
      type: object
      required: [email]
      properties:
        email:
          type: string
        address:
          type: object
          required: [postalCode]
          properties:
            postalCode:
              type: string`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "breaking");
  assert.equal(result.diagnostics.length, 0);
  assert.deepEqual(
    result.findings.map((f) => ({
      rule: f.rule,
      method: f.method,
      path: f.path,
      field: f.field,
    })),
    [
      {
        rule: "REQUEST_BODY_BECAME_REQUIRED",
        method: "POST",
        path: "/orders",
        field: "$",
      },
      {
        rule: "REQUEST_FIELD_BECAME_REQUIRED",
        method: "POST",
        path: "/orders",
        field: "$.currency",
      },
      {
        rule: "REQUEST_FIELD_BECAME_REQUIRED",
        method: "POST",
        path: "/orders",
        field: "$.customer.address.postalCode",
      },
      {
        rule: "REQUEST_FIELD_BECAME_REQUIRED",
        method: "POST",
        path: "/orders",
        field: "$.customer.email",
      },
      {
        rule: "REQUEST_FIELD_BECAME_REQUIRED",
        method: "POST",
        path: "/orders",
        field: "$.items[*].sku",
      },
      {
        rule: "REQUEST_BODY_BECAME_REQUIRED",
        method: "POST",
        path: "/ping",
        field: "$",
      },
    ],
  );
});

test("Rule 2: detects switching non-JSON requestBody to required JSON requestBody", () => {
  const base = yamlSpec(`paths:
  /upload:
    post:
      requestBody:
        required: true
        content:
          text/plain:
            schema:
              type: string
      responses:
        "200":
          description: OK`);

  const head = yamlSpec(`paths:
  /upload:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
      responses:
        "200":
          description: OK`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "breaking");
  assert.deepEqual(
    result.findings.map((f) => ({ rule: f.rule, field: f.field })),
    [{ rule: "REQUEST_BODY_BECAME_REQUIRED", field: "$" }],
  );
});

test("Rule 2: newly introduced optional object (or optional requestBody) with required child passes", () => {
  const base = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [productId]
              properties:
                productId:
                  type: string
      responses:
        "201":
          description: Created
  /drafts:
    post:
      responses:
        "200":
          description: OK`);

  const head = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [productId]
              properties:
                productId:
                  type: string
                shipping:
                  type: object
                  required: [postalCode, country]
                  properties:
                    postalCode:
                      type: string
                    country:
                      type: string
      responses:
        "201":
          description: Created
  /drafts:
    post:
      requestBody:
        required: false
        content:
          application/json:
            schema:
              type: object
              required: [title]
              properties:
                title:
                  type: string
      responses:
        "200":
          description: OK`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "pass");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.diagnostics, []);
});

test("Rule 3: detects removed string enum values and ignores added or relaxed enums", () => {
  const base = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                paymentMethod:
                  type: string
                  enum: [CARD, BANK_TRANSFER, CASH, CHECK]
                priority:
                  type: string
                  enum: [STANDARD, EXPRESS]
                channel:
                  type: string
                  enum: [WEB, MOBILE]
                nested:
                  type: object
                  properties:
                    region:
                      type: string
                      enum: [US, EU, APAC]
      responses:
        "200":
          description: OK`);

  const head = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                paymentMethod:
                  type: string
                  enum: [CARD, BANK_TRANSFER]
                priority:
                  type: string
                  enum: [EXPRESS, STANDARD, OVERNIGHT]
                channel:
                  type: string
                nested:
                  type: object
                  properties:
                    region:
                      type: string
                      enum: [US, EU]
      responses:
        "200":
          description: OK`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "breaking");
  assert.equal(result.findings.length, 2);
  assert.equal(result.findings[0]!.rule, "REQUEST_ENUM_VALUES_REMOVED");
  assert.equal(result.findings[0]!.field, "$.nested.region");
  assert.deepEqual(result.findings[0]!.removedValues, ["APAC"]);
  assert.match(result.findings[0]!.message, /APAC/);

  assert.equal(result.findings[1]!.rule, "REQUEST_ENUM_VALUES_REMOVED");
  assert.equal(result.findings[1]!.field, "$.paymentMethod");
  assert.deepEqual(result.findings[1]!.removedValues, ["CASH", "CHECK"]);
  assert.match(result.findings[1]!.message, /CASH/);
  assert.match(result.findings[1]!.message, /CHECK/);
});

test("Rule 4: detects response required fields removed or made optional (top-level and nested)", () => {
  const base = yamlSpec(`paths:
  /orders/{id}:
    get:
      responses:
        "200":
          $ref: "#/components/responses/OrderOk"
        "404":
          description: Not Found
          content:
            application/json:
              schema:
                type: object
                required: [error]
                properties:
                  error:
                    type: string
components:
  responses:
    OrderOk:
      description: OK
      content:
        application/json:
          schema:
            type: object
            required: [orderId, total, note]
            properties:
              orderId:
                type: string
              total:
                type: number
              note:
                type: string
              optionalExtra:
                type: string
              shipping:
                type: object
                required: [carrier, trackingCode]
                properties:
                  carrier:
                    type: string
                  trackingCode:
                    type: string`);

  const head = yamlSpec(`paths:
  /orders/{id}:
    get:
      responses:
        "200":
          $ref: "#/components/responses/OrderOk"
        "404":
          description: Not Found
          content:
            application/json:
              schema:
                type: object
                properties: {}
components:
  responses:
    OrderOk:
      description: OK
      content:
        application/json:
          schema:
            type: object
            required: [orderId]
            properties:
              orderId:
                type: string
              total:
                type: number
              shipping:
                type: object
                required: [carrier]
                properties:
                  carrier:
                    type: string
                  trackingCode:
                    type: string`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "breaking");
  assert.equal(result.diagnostics.length, 0);
  assert.deepEqual(
    result.findings.map((f) => ({
      rule: f.rule,
      method: f.method,
      path: f.path,
      statusCode: f.statusCode,
      field: f.field,
    })),
    [
      {
        rule: "RESPONSE_REQUIRED_FIELD_BECAME_OPTIONAL",
        method: "GET",
        path: "/orders/{id}",
        statusCode: "200",
        field: "$.shipping.trackingCode",
      },
      {
        rule: "RESPONSE_REQUIRED_FIELD_BECAME_OPTIONAL",
        method: "GET",
        path: "/orders/{id}",
        statusCode: "200",
        field: "$.total",
      },
      {
        rule: "RESPONSE_REQUIRED_FIELD_REMOVED",
        method: "GET",
        path: "/orders/{id}",
        statusCode: "200",
        field: "$.note",
      },
    ],
  );
});

test("diamond sibling $refs resolve cleanly without triggering recursive ref false positives", () => {
  const spec = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                billingAddress:
                  $ref: "#/components/schemas/Address"
                shippingAddress:
                  $ref: "#/components/schemas/Address"
      responses:
        "200":
          description: OK
components:
  schemas:
    Address:
      type: object
      required: [line1]
      properties:
        line1:
          type: string`);

  const result = compareSpecs(
    { content: spec, sourceLabel: "base.yaml" },
    { content: spec, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "pass");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.diagnostics, []);
});

test("incomplete comparisons report exact location and preserve already identified findings", () => {
  const base = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [productId]
              properties:
                productId:
                  type: string
                customer:
                  $ref: "#/components/schemas/MissingCustomer"
                externalField:
                  $ref: "./common.yaml#/ExternalType"
                node:
                  $ref: "#/components/schemas/Node"
                composed:
                  oneOf:
                    - type: string
                    - type: integer
      responses:
        "200":
          description: OK
components:
  schemas:
    Node:
      type: object
      properties:
        value:
          type: string
        next:
          $ref: "#/components/schemas/Node"`);

  const head = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [productId, currency]
              properties:
                productId:
                  type: string
                currency:
                  type: string
                customer:
                  type: object
                externalField:
                  type: string
                node:
                  $ref: "#/components/schemas/Node"
                composed:
                  type: string
      responses:
        "200":
          description: OK
components:
  schemas:
    Node:
      type: object
      required: [value]
      properties:
        value:
          type: string
        next:
          $ref: "#/components/schemas/Node"`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );

  assert.equal(result.status, "incomplete");

  // Findings identified before/around incomplete subtrees are preserved
  assert.deepEqual(
    result.findings.map((f) => ({ rule: f.rule, field: f.field })),
    [
      { rule: "REQUEST_FIELD_BECAME_REQUIRED", field: "$.currency" },
      { rule: "REQUEST_FIELD_BECAME_REQUIRED", field: "$.node.value" },
    ],
  );

  const diagCodes = result.diagnostics.map((d) => d.code);
  assert.ok(diagCodes.includes("UNRESOLVED_REF"));
  assert.ok(diagCodes.includes("EXTERNAL_REF"));
  assert.ok(diagCodes.includes("RECURSIVE_REF"));
  assert.ok(diagCodes.includes("UNSUPPORTED_SCHEMA_COMPOSITION"));

  const unresolved = result.diagnostics.find((d) => d.code === "UNRESOLVED_REF")!;
  assert.equal(unresolved.location, "POST /orders request $.customer");
  assert.equal(unresolved.ref, "#/components/schemas/MissingCustomer");

  const recursive = result.diagnostics.find((d) => d.code === "RECURSIVE_REF")!;
  assert.equal(recursive.location, "POST /orders request $.node.next");
  assert.equal(recursive.ref, "#/components/schemas/Node");

  const composition = result.diagnostics.find(
    (d) => d.code === "UNSUPPORTED_SCHEMA_COMPOSITION",
  )!;
  assert.equal(composition.location, "POST /orders request $.composed");
  assert.equal(composition.keyword, "oneOf");
});

test("rejects malformed specs and unsupported OpenAPI versions as incomplete", () => {
  const valid = yamlSpec(`paths: {}`);

  const malformed = compareSpecs(
    { content: "openapi: 3.0.3\npaths:\n  /orders: [unclosed", sourceLabel: "bad.yaml" },
    { content: valid, sourceLabel: "good.yaml" },
  );
  assert.equal(malformed.status, "incomplete");
  assert.equal(malformed.diagnostics[0]?.code, "PARSE_ERROR");

  const swagger2 = compareSpecs(
    { content: 'swagger: "2.0"\npaths: {}', sourceLabel: "swagger.yaml" },
    { content: valid, sourceLabel: "good.yaml" },
  );
  assert.equal(swagger2.status, "incomplete");
  assert.equal(swagger2.diagnostics[0]?.code, "UNSUPPORTED_OPENAPI_VERSION");

  const missingPaths = compareSpecs(
    { content: "openapi: 3.0.0\ninfo:\n  title: X\n  version: 1.0", sourceLabel: "no-paths.yaml" },
    { content: valid, sourceLabel: "good.yaml" },
  );
  assert.equal(missingPaths.status, "incomplete");
  assert.equal(missingPaths.diagnostics[0]?.code, "INVALID_SPEC");
});

test("produces deterministic findings and parseable JSON regardless of property/path key ordering", () => {
  const baseA = yamlSpec(`paths:
  /zeta:
    delete:
      responses:
        "204":
          description: Deleted
  /alpha:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                second:
                  type: string
                first:
                  type: string
      responses:
        "200":
          description: OK`);

  const headA = yamlSpec(`paths:
  /alpha:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [second, first]
              properties:
                second:
                  type: string
                first:
                  type: string
      responses:
        "200":
          description: OK`);

  const baseB = yamlSpec(`paths:
  /alpha:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                first:
                  type: string
                second:
                  type: string
      responses:
        "200":
          description: OK
  /zeta:
    delete:
      responses:
        "204":
          description: Deleted`);

  const headB = yamlSpec(`paths:
  /alpha:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [first, second]
              properties:
                first:
                  type: string
                second:
                  type: string
      responses:
        "200":
          description: OK`);

  const resA = compareSpecs(
    { content: baseA, sourceLabel: "baseA.yaml" },
    { content: headA, sourceLabel: "headA.yaml" },
  );
  const resB = compareSpecs(
    { content: baseB, sourceLabel: "baseB.yaml" },
    { content: headB, sourceLabel: "headB.yaml" },
  );

  assert.equal(formatJsonResult(resA), formatJsonResult(resB));
  const parsed = JSON.parse(formatJsonResult(resA)) as {
    status: string;
    findings: Array<{ path: string; field?: string }>;
    diagnostics: unknown[];
  };
  assert.equal(parsed.status, "breaking");
  assert.equal(parsed.findings.length, 3);
  assert.equal(parsed.findings[0]!.field, "$.first");
  assert.equal(parsed.findings[1]!.field, "$.second");
  assert.equal(parsed.findings[2]!.path, "/zeta");
});

test("detects mutual $ref cycles, circular YAML aliases, excessive aliases, and OpenAPI 3.1.0 without crashing", () => {
  const valid = yamlSpec(`paths: {}`);

  const mutualCycle = yamlSpec(`paths:
  /nodes:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/NodeA"
      responses:
        "200":
          description: OK
components:
  schemas:
    NodeA:
      type: object
      properties:
        b:
          $ref: "#/components/schemas/NodeB"
    NodeB:
      type: object
      properties:
        a:
          $ref: "#/components/schemas/NodeA"`);

  const mutualRes = compareSpecs(
    { content: mutualCycle, sourceLabel: "base.yaml" },
    { content: mutualCycle, sourceLabel: "head.yaml" },
  );
  assert.equal(mutualRes.status, "incomplete");
  assert.equal(mutualRes.diagnostics[0]?.code, "RECURSIVE_REF");
  assert.equal(mutualRes.diagnostics[0]?.location, "POST /nodes request $.b.a");

  const circularAlias = yamlSpec(`paths:
  /nodes:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema: &node
              type: object
              properties:
                next: *node
      responses:
        "200":
          description: OK`);

  const aliasRes = compareSpecs(
    { content: circularAlias, sourceLabel: "circ.yaml" },
    { content: circularAlias, sourceLabel: "circ.yaml" },
  );
  assert.equal(aliasRes.status, "incomplete");
  assert.equal(aliasRes.diagnostics[0]?.code, "RECURSIVE_REF");
  assert.equal(aliasRes.diagnostics[0]?.location, "POST /nodes request $.next");

  // Excessive YAML alias expansion throws inside doc.toJS() unless caught
  const aliasRefs = Array.from({ length: 120 }, (_, idx) => `        f${idx}: *val`).join("\n");
  const aliasBomb = yamlSpec(`x-anchor: &val
  type: string
paths:
  /bomb:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
${aliasRefs}`);
  const bombRes = compareSpecs(
    { content: aliasBomb, sourceLabel: "bomb.yaml" },
    { content: valid, sourceLabel: "good.yaml" },
  );
  assert.equal(bombRes.status, "incomplete");
  assert.equal(bombRes.diagnostics[0]?.code, "PARSE_ERROR");

  const oas31 = `openapi: 3.1.0\ninfo:\n  title: X\n  version: 1.0\npaths: {}`;
  const oas31Res = compareSpecs(
    { content: oas31, sourceLabel: "31.yaml" },
    { content: valid, sourceLabel: "good.yaml" },
  );
  assert.equal(oas31Res.status, "incomplete");
  assert.equal(oas31Res.diagnostics[0]?.code, "UNSUPPORTED_OPENAPI_VERSION");
});

test("supports JSON Pointer ~1/~0 escaping and compatible evolutions across all rule categories", () => {
  const base = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: false
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/Order~1Create"
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                type: object
                required: [id]
                properties:
                  id:
                    type: string
                  deprecatedNote:
                    type: string
components:
  schemas:
    "Order/Create":
      type: object
      required: [productId]
      properties:
        productId:
          type: string
        status:
          type: string
          enum: [NEW, HOLD]`);

  const head = yamlSpec(`paths:
  /orders:
    post:
      requestBody:
        required: false
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/Order~1Create"
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                type: object
                required: [id, createdAt]
                properties:
                  id:
                    type: string
                  createdAt:
                    type: string
  /orders/{id}:
    get:
      responses:
        "200":
          description: OK
components:
  schemas:
    "Order/Create":
      type: object
      required: [productId]
      properties:
        productId:
          type: string
        note:
          type: string
        status:
          type: string
          enum: [HOLD, NEW, EXPEDITED]`);

  const result = compareSpecs(
    { content: base, sourceLabel: "base.yaml" },
    { content: head, sourceLabel: "head.yaml" },
  );
  assert.equal(result.status, "pass");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.diagnostics, []);
});
