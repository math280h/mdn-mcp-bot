import { describe, expect, test } from 'bun:test';
import {
  buildCommandSpecs,
  buildSlashCommand,
  sanitizeName,
  schemaToKind,
  type ToolDefinition,
  toCommandSpec,
  toOptionSpec,
  truncate,
} from './schema';

// The three tools the MDN MCP server exposes today, as returned by tools/list.
const MDN_TOOLS: ToolDefinition[] = [
  {
    name: 'search',
    description: 'Search MDN for documentation about web technologies.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: "search terms: e.g. 'array methods'" } },
      required: ['query'],
    },
  },
  {
    name: 'get-doc',
    description: 'Retrieve a page of MDN documentation as markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: "path or full URL: e.g. '/en-US/docs/Web/API/Headers'",
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'get-compat',
    description: "Retrieve MDN's Browser Compatibility Data.",
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: "BCD feature path (e.g., 'api.fetch')" } },
      required: ['key'],
    },
  },
];

describe('sanitizeName', () => {
  test('keeps valid lowercase names with hyphens', () => {
    expect(sanitizeName('get-doc')).toBe('get-doc');
    expect(sanitizeName('search')).toBe('search');
  });

  test('lowercases and replaces invalid characters', () => {
    expect(sanitizeName('Get Doc!')).toBe('get-doc');
    expect(sanitizeName('My_Tool.v2')).toBe('my_tool-v2');
  });

  test('trims leading/trailing separators and collapses runs', () => {
    expect(sanitizeName('--a---b--')).toBe('a-b');
  });

  test('truncates to 32 characters', () => {
    expect(sanitizeName('a'.repeat(50)).length).toBe(32);
  });

  test('falls back when nothing valid remains', () => {
    expect(sanitizeName('!!!', 'fallback')).toBe('fallback');
  });
});

describe('truncate', () => {
  test('leaves short strings untouched', () => {
    expect(truncate('hello', 10)).toBe('hello');
  });

  test('adds an ellipsis when shortening', () => {
    expect(truncate('hello world', 5)).toBe('he...');
    expect(truncate('hello world', 5).length).toBe(5);
  });
});

describe('schemaToKind', () => {
  test('maps primitive types', () => {
    expect(schemaToKind({ type: 'string' })).toBe('string');
    expect(schemaToKind({ type: 'integer' })).toBe('integer');
    expect(schemaToKind({ type: 'number' })).toBe('number');
    expect(schemaToKind({ type: 'boolean' })).toBe('boolean');
  });

  test('maps arrays and objects to json', () => {
    expect(schemaToKind({ type: 'array' })).toBe('json');
    expect(schemaToKind({ type: 'object' })).toBe('json');
  });

  test('handles nullable union types and missing types', () => {
    expect(schemaToKind({ type: ['string', 'null'] })).toBe('string');
    expect(schemaToKind({})).toBe('string');
  });
});

describe('toOptionSpec', () => {
  test('builds a required string option', () => {
    const spec = toOptionSpec('query', { type: 'string', description: 'terms' }, true);
    expect(spec).toMatchObject({
      name: 'query',
      propName: 'query',
      kind: 'string',
      required: true,
    });
    expect(spec.description).toBe('terms');
  });

  test('applies numeric bounds, rounding for integers', () => {
    const spec = toOptionSpec('count', { type: 'integer', minimum: 1.2, maximum: 9.8 }, false);
    expect(spec).toMatchObject({ kind: 'integer', minValue: 2, maxValue: 9 });
  });

  test('derives choices from enum', () => {
    const spec = toOptionSpec('mode', { type: 'string', enum: ['a', 'b'] }, false);
    expect(spec.choices).toEqual([
      { name: 'a', value: 'a' },
      { name: 'b', value: 'b' },
    ]);
  });

  test('flags array/object inputs as JSON', () => {
    const spec = toOptionSpec('tags', { type: 'array', description: 'list' }, false);
    expect(spec.kind).toBe('json');
    expect(spec.description).toContain('(JSON)');
  });
});

describe('toCommandSpec', () => {
  test('maps each MDN tool to a valid command spec', () => {
    for (const tool of MDN_TOOLS) {
      const spec = toCommandSpec(tool);
      expect(spec.toolName).toBe(tool.name);
      expect(spec.name).toBe(tool.name); // already Discord-safe
      expect(spec.description.length).toBeLessThanOrEqual(100);
      expect(spec.options).toHaveLength(1);
      expect(spec.options[0]?.required).toBe(true);
    }
  });

  test('applies a command prefix', () => {
    const spec = toCommandSpec(MDN_TOOLS[0] as ToolDefinition, { prefix: 'mdn-' });
    expect(spec.name).toBe('mdn-search');
    expect(spec.toolName).toBe('search');
  });

  test('orders required options before optional ones', () => {
    const tool: ToolDefinition = {
      name: 'demo',
      inputSchema: {
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } },
        required: ['c'],
      },
    };
    const spec = toCommandSpec(tool);
    expect(spec.options.map((o) => o.name)).toEqual(['c', 'a', 'b']);
    expect(spec.options[0]?.required).toBe(true);
  });

  test('sanitizes a hostile tool name and dedupes options', () => {
    const tool: ToolDefinition = {
      name: 'Weird Tool!!',
      inputSchema: {
        type: 'object',
        properties: { 'My Field': { type: 'string' }, 'my-field': { type: 'string' } },
      },
    };
    const spec = toCommandSpec(tool);
    expect(spec.name).toBe('weird-tool');
    const names = spec.options.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length); // all unique
  });
});

describe('buildCommandSpecs', () => {
  test('produces globally unique command names', () => {
    const tools: ToolDefinition[] = [
      { name: 'a b' },
      { name: 'a/b' }, // sanitizes to the same base 'a-b'
    ];
    const specs = buildCommandSpecs(tools);
    const names = specs.map((s) => s.name);
    expect(new Set(names).size).toBe(2);
  });
});

describe('buildSlashCommand', () => {
  test('produces JSON Discord will accept for every MDN tool', () => {
    for (const spec of buildCommandSpecs(MDN_TOOLS)) {
      const json = buildSlashCommand(spec).toJSON();
      expect(json.name).toBe(spec.name);
      expect(json.name).toMatch(/^[a-z0-9_-]{1,32}$/);
      expect(json.description.length).toBeGreaterThan(0);
      expect(json.description.length).toBeLessThanOrEqual(100);
      for (const option of json.options ?? []) {
        expect(option.name).toMatch(/^[a-z0-9_-]{1,32}$/);
        expect(option.description.length).toBeLessThanOrEqual(100);
      }
    }
  });

  test('renders an integer option with bounds and choices', () => {
    const spec = toCommandSpec({
      name: 'demo',
      inputSchema: {
        type: 'object',
        properties: { n: { type: 'integer', minimum: 0, maximum: 10, description: 'count' } },
        required: ['n'],
      },
    });
    const json = buildSlashCommand(spec).toJSON();
    const option = json.options?.[0] as { name: string; min_value?: number; max_value?: number };
    expect(option.name).toBe('n');
    expect(option.min_value).toBe(0);
    expect(option.max_value).toBe(10);
  });
});
