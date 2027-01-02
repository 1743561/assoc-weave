import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildTouchTool,
  buildSubjectiveChoiceTool,
  buildShortTermTool,
  installHostBridge,
} from '../src/plugin/host-bridge.mjs';

// DSH 0.4.0-rc.2 (`@deepseek-ai/dsh-tools/src/json-schema.ts`
// assertSupportedJsonSchema) validates every tool's output.schema at
// ctx.tools.register(). Its enforced subset rejects JSON Schema `type` arrays
// (e.g. `type: ['string', 'null']`); nullable/union values must be expressed
// with `oneOf`. This helper is a dependency-free equivalent of that subset
// check so the regression is caught without requiring the DSH runtime.
const DSH_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const CONSTRAINT_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples']);
const ONE_OF_ONLY = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const'];

function dshSchemaViolations(schema, path = 'schema', out = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    out.push(`${path} must be a schema object`);
    return out;
  }
  for (const key of Object.keys(schema)) {
    if (CONSTRAINT_KEYWORDS.has(key)) continue;
    if (ANNOTATION_KEYWORDS.has(key)) {
      if ((key === 'description' || key === 'title') && typeof schema[key] !== 'string') {
        out.push(`${path}.${key} must be a string`);
      }
      continue;
    }
    out.push(`${path}.${key} is not a supported keyword (subset: type/oneOf/properties/required/additionalProperties/items/enum/const + annotations)`);
  }
  const hasType = Object.hasOwn(schema, 'type');
  const hasOneOf = Object.hasOwn(schema, 'oneOf');
  if (hasType && hasOneOf) {
    out.push(`${path} cannot declare both type and oneOf`);
    return out;
  }
  if (!hasType && !hasOneOf) {
    for (const key of ONE_OF_ONLY) {
      if (Object.hasOwn(schema, key)) out.push(`${path}.${key} requires type or oneOf`);
    }
    return out;
  }
  if (hasOneOf) {
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2) {
      out.push(`${path}.oneOf must be an array of at least two schemas`);
    } else {
      schema.oneOf.forEach((branch, index) => dshSchemaViolations(branch, `${path}.oneOf[${index}]`, out));
    }
    return out;
  }
  const type = schema.type;
  if (Array.isArray(type)) {
    out.push(`${path}.type must be a single type string (type arrays are not supported)`);
    return out;
  }
  if (typeof type !== 'string' || !DSH_SCHEMA_TYPES.has(type)) {
    out.push(`${path}.type must be one of ${[...DSH_SCHEMA_TYPES].join('/')}`);
    return out;
  }
  if (Object.hasOwn(schema, 'properties')) {
    if (type !== 'object') out.push(`${path}.properties is not supported on type "${type}"`);
    else if (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
      out.push(`${path}.properties must be an object of schemas`);
    } else {
      for (const [key, value] of Object.entries(schema.properties)) {
        dshSchemaViolations(value, `${path}.properties.${key}`, out);
      }
    }
  }
  if (Object.hasOwn(schema, 'required')) {
    if (type !== 'object') out.push(`${path}.required is not supported on type "${type}"`);
    else if (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== 'string')) {
      out.push(`${path}.required must be an array of strings`);
    } else if (schema.properties && typeof schema.properties === 'object') {
      for (const name of schema.required) {
        if (!Object.hasOwn(schema.properties, name)) out.push(`${path}.required references unknown property "${name}"`);
      }
    }
  }
  if (Object.hasOwn(schema, 'additionalProperties')) {
    if (type !== 'object') out.push(`${path}.additionalProperties is not supported on type "${type}"`);
    else if (typeof schema.additionalProperties !== 'boolean') out.push(`${path}.additionalProperties must be a boolean`);
  }
  if (Object.hasOwn(schema, 'items')) {
    if (type !== 'array') out.push(`${path}.items is not supported on type "${type}"`);
    else dshSchemaViolations(schema.items, `${path}.items`, out);
  }
  for (const key of ['enum', 'const']) {
    if (!Object.hasOwn(schema, key)) continue;
    if (!['string', 'number', 'integer', 'boolean', 'null'].includes(type)) {
      out.push(`${path}.${key} is not supported on type "${type}"`);
    } else if (key === 'enum' && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
      out.push(`${path}.enum must be a non-empty array`);
    }
  }
  return out;
}

function buildTools() {
  return [
    buildTouchTool(() => null),
    buildSubjectiveChoiceTool(() => null, () => true),
    buildShortTermTool(() => null, () => true),
  ];
}

test('DSH 0.4 schema subset: host-bridge tool output schemas are registerable', () => {
  const tools = buildTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['assocweave_touch', 'assocweave_choose', 'assocweave_recent']);
  for (const tool of tools) {
    assert.deepEqual(dshSchemaViolations(tool.output.schema), [], `${tool.name} output.schema must be accepted by DSH 0.4`);
  }
});

test('DSH 0.4 schema subset: union/nullable uses oneOf, not type arrays', () => {
  const choose = buildSubjectiveChoiceTool(() => null, () => true);
  const recent = buildShortTermTool(() => null, () => true);
  assert.equal(choose.output.schema.properties.recordId.type, undefined);
  assert.equal(choose.output.schema.properties.recordId.oneOf.length, 2);
  assert.equal(recent.output.schema.properties.discarded.type, undefined);
  assert.equal(recent.output.schema.properties.discarded.oneOf.length, 2);
  assert.equal(recent.output.schema.properties.nextOffset.type, undefined);
  assert.equal(recent.output.schema.properties.nextOffset.oneOf.length, 2);

  // The subset checker itself must fail on the old shape (non-vacuous guard).
  const violations = dshSchemaViolations({ type: 'object', properties: { x: { type: ['string', 'null'] } } });
  assert.ok(violations.some((line) => line === 'schema.properties.x.type must be a single type string (type arrays are not supported)'));
});

test('host bridge: flags on registers touch + choose + recent through a DSH-style schema-validating registry', () => {
  const registered = new Map();
  const warnings = [];
  const services = {
    tools: {
      register(definition) {
        const violations = dshSchemaViolations(definition.output.schema);
        if (violations.length) throw new Error(`unsupported JSON schema: ${violations.join('; ')}`);
        registered.set(definition.name, definition);
        return () => registered.delete(definition.name);
      },
    },
  };
  const ctx = {
    logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    on() { return () => {}; },
    inject(deps, callback) {
      if (!deps.every((dep) => Object.hasOwn(services, dep))) return;
      callback({ get: (key) => services[key], effect() {} });
    },
    tools: services.tools,
    effect() {},
  };
  const provider = {
    registerConsumer() { return { dispose() {}, status: () => ({ connected: false }) }; },
  };
  const bridge = installHostBridge(ctx, provider, { subjectiveEncoding: true, shortTermMemory: true });
  try {
    assert.deepEqual([...registered.keys()].sort(), ['assocweave_choose', 'assocweave_recent', 'assocweave_touch']);
    assert.deepEqual(warnings, [], 'no tool registration failure should be swallowed');
  } finally {
    bridge.close();
  }
});
