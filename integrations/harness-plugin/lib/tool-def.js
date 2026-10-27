/**
 * Self-contained tool definition helper.
 *
 * The plugin deliberately imports nothing from the DSH installation: a bundle
 * installed from a local directory is linked outside the profile's module scope,
 * where `@deepseek-ai/*` packages do not resolve. This module compiles the same
 * compact schema DSL the DSH `defineTool` accepts into plain JSON Schema and
 * validates model arguments before execution.
 */

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);
const ANNOTATIONS = ['description', 'title', 'default', 'examples'];

/**
 * Copy the supported annotation keywords.
 * @param {object} spec - author schema.
 * @returns {object} annotations.
 */
function annotations(spec) {
  const result = {};
  for (const key of ANNOTATIONS) {
    if (Object.hasOwn(spec, key)) result[key] = spec[key];
  }
  return result;
}

/**
 * Compile a value schema into the JSON Schema subset DSH enforces.
 * @param {object} spec - author schema.
 * @returns {object} raw JSON Schema.
 */
export function toValueSchema(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('schema must be an object');
  }

  if (Object.hasOwn(spec, 'oneOf')) {
    if (Object.hasOwn(spec, 'type')) throw new TypeError('schema cannot declare both type and oneOf');
    if (!Array.isArray(spec.oneOf) || spec.oneOf.length < 2) throw new TypeError('oneOf needs at least two schemas');
    return { oneOf: spec.oneOf.map((entry) => toValueSchema(entry)), ...annotations(spec) };
  }

  const type = spec.type;
  if (type === 'json') {
    // An annotation-only schema accepts any JSON value.
    return annotations(spec);
  }
  if (type === 'object') {
    const node = {
      type: 'object',
      additionalProperties: spec.additionalProperties === true,
      ...annotations(spec),
    };
    if (spec.properties !== undefined) {
      const properties = {};
      const required = [];
      for (const [name, child] of Object.entries(spec.properties)) {
        properties[name] = toValueSchema(child);
        if (child.required === true) required.push(name);
      }
      node.properties = properties;
      if (required.length > 0) node.required = required;
    }
    return node;
  }
  if (type === 'array') {
    const node = { type: 'array', ...annotations(spec) };
    if (spec.items !== undefined) node.items = toValueSchema(spec.items);
    return node;
  }
  if (!SCALAR_TYPES.has(type)) {
    throw new TypeError(`unsupported schema type: ${String(type)}`);
  }
  const node = { type, ...annotations(spec) };
  if (Object.hasOwn(spec, 'enum')) {
    if (!Array.isArray(spec.enum) || spec.enum.length === 0) throw new TypeError('enum must be a non-empty array');
    node.enum = [...spec.enum];
  }
  if (Object.hasOwn(spec, 'const')) node.const = spec.const;
  return node;
}

/**
 * Compile the implicit parameter object.
 * @param {Record<string, object>} parameters - per-property schemas.
 * @returns {object} raw JSON Schema object.
 */
export function toParameterSchema(parameters) {
  const properties = {};
  const required = [];
  for (const [name, spec] of Object.entries(parameters)) {
    properties[name] = toValueSchema(spec);
    if (spec.required === true) required.push(name);
  }
  const schema = { type: 'object', additionalProperties: false, properties };
  if (required.length > 0) schema.required = required;
  return schema;
}

/**
 * Describe a JSON value's type for an error message.
 * @param {unknown} value - candidate value.
 * @returns {string} type name.
 */
function describe(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Validate a value against the compiled subset.
 * @param {object} schema - compiled schema.
 * @param {unknown} value - candidate value.
 * @param {string} path - path used in the error message.
 */
function check(schema, value, path) {
  if (Object.hasOwn(schema, 'oneOf')) {
    const matches = schema.oneOf.filter((branch) => {
      try {
        check(branch, value, path);
        return true;
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) throw new Error(`参数 ${path} 不符合允许的结构`);
    return;
  }

  const type = schema.type;
  if (type === undefined) return;

  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`参数 ${path} 必须是对象，收到 ${describe(value)}`);
    }
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) throw new Error(`参数 ${path}.${name} 不能为空`);
    }
    for (const [name, child] of Object.entries(properties)) {
      if (!Object.hasOwn(value, name)) continue;
      check(child, value[name], `${path}.${name}`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) throw new Error(`参数 ${path}.${key} 不是可接受的字段`);
      }
    }
    return;
  }

  if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(`参数 ${path} 必须是数组，收到 ${describe(value)}`);
    if (schema.items !== undefined) {
      value.forEach((entry, index) => check(schema.items, entry, `${path}[${index}]`));
    }
    return;
  }

  const valid = (
    (type === 'string' && typeof value === 'string')
    || (type === 'number' && typeof value === 'number' && Number.isFinite(value))
    || (type === 'integer' && Number.isInteger(value))
    || (type === 'boolean' && typeof value === 'boolean')
    || (type === 'null' && value === null)
  );
  if (!valid) throw new Error(`参数 ${path} 必须是 ${type}，收到 ${describe(value)}`);
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    throw new Error(`参数 ${path} 必须是 ${schema.enum.join(' / ')} 之一`);
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    throw new Error(`参数 ${path} 必须是 ${String(schema.const)}`);
  }
}

/**
 * Define a registry-ready tool without importing the DSH tool runtime.
 * @param {object} options - tool options.
 * @param {string} options.name - model-facing name.
 * @param {string} options.description - model-facing description.
 * @param {Record<string, object>} options.parameters - parameter schema DSL.
 * @param {{schema: object, render: (args: object, value: object) => object[]}} options.output - output contract.
 * @param {(args: object, exec: object) => Promise<object>} options.execute - implementation.
 * @returns {object} tool definition accepted by `ctx.tools.register`.
 */
export function defineTool(options) {
  const { name, description, parameters, output, execute } = options;
  if (typeof name !== 'string' || name === '') throw new TypeError('defineTool requires a name');
  if (typeof description !== 'string' || description === '') throw new TypeError('defineTool requires a description');
  if (typeof execute !== 'function') throw new TypeError(`defineTool(${name}) requires an execute function`);
  if (output === undefined || typeof output.render !== 'function') throw new TypeError(`defineTool(${name}) requires output.render`);

  const schema = toParameterSchema(parameters ?? {});
  const outputSchema = toValueSchema(output.schema);

  return {
    name,
    description,
    parameters: schema,
    output: { schema: outputSchema, render: output.render },
    async execute(args, exec) {
      check(schema, args, 'args');
      return execute(args, exec);
    },
  };
}
