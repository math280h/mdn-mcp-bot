import {
  SlashCommandBuilder,
  type SlashCommandIntegerOption,
  type SlashCommandNumberOption,
} from 'discord.js';

/**
 * Translates MCP tool definitions (JSON Schema) into Discord slash commands.
 */

// Discord's documented limits for application commands.
const MAX_NAME = 32;
const MAX_DESCRIPTION = 100;
const MAX_OPTIONS = 25;
const MAX_CHOICES = 25;
const MAX_STRING_LENGTH = 6000;

/** How a tool input maps onto a Discord option type. */
export type OptionKind = 'string' | 'integer' | 'number' | 'boolean' | 'json';

export interface OptionSpec {
  /** Discord option name (sanitized). */
  name: string;
  /** Original JSON Schema property name, used when calling the tool. */
  propName: string;
  description: string;
  required: boolean;
  kind: OptionKind;
  choices?: { name: string; value: string | number }[];
  minValue?: number;
  maxValue?: number;
  minLength?: number;
  maxLength?: number;
}

export interface CommandSpec {
  /** Discord command name (sanitized, prefixed). */
  name: string;
  description: string;
  /** Original MCP tool name, used when calling the tool. */
  toolName: string;
  options: OptionSpec[];
}

/** Minimal structural shape of an MCP tool; compatible with the SDK's type. */
export interface ToolDefinition {
  name: string;
  description?: string;
  title?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

interface JsonSchema {
  type?: string | string[];
  description?: string;
  title?: string;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

/**
 * Coerce an arbitrary string into a valid Discord command/option name:
 * lowercase, only `[a-z0-9_-]`, max 32 chars. Falls back when nothing survives.
 */
export function sanitizeName(raw: string, fallback = 'command'): string {
  let name = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+/, '')
    .slice(0, MAX_NAME)
    .replace(/[-_]+$/, '');
  if (name.length === 0) name = fallback.slice(0, MAX_NAME);
  return name;
}

/** Truncate text to `max` characters, using an ellipsis when shortened. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 3) return text.slice(0, max);
  return `${text.slice(0, max - 3)}...`;
}

/** Pick the first non-empty candidate, defaulting and truncating to a Discord description. */
function describe(...candidates: (string | undefined)[]): string {
  const text =
    candidates.find((c) => c && c.trim().length > 0)?.trim() ?? 'No description provided.';
  return truncate(text, MAX_DESCRIPTION);
}

/** Resolve a JSON Schema `type` (which may be an array, e.g. ['string','null']). */
function resolveType(schema: JsonSchema): string | undefined {
  if (Array.isArray(schema.type)) return schema.type.find((t) => t !== 'null');
  return schema.type;
}

/** Map a JSON Schema fragment to the Discord option kind we will render. */
export function schemaToKind(schema: JsonSchema): OptionKind {
  switch (resolveType(schema)) {
    case 'integer':
      return 'integer';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
    case 'object':
      // Discord has no array/object option; accept JSON text and parse on call.
      return 'json';
    default:
      // Untyped inputs map to a string option.
      return 'string';
  }
}

/** Build a single option spec from one JSON Schema property. */
export function toOptionSpec(propName: string, rawSchema: unknown, required: boolean): OptionSpec {
  const schema = (rawSchema && typeof rawSchema === 'object' ? rawSchema : {}) as JsonSchema;
  const kind = schemaToKind(schema);

  const spec: OptionSpec = {
    name: sanitizeName(propName, 'option'),
    propName,
    description: describe(schema.description, schema.title, propName),
    required,
    kind,
  };

  if (kind === 'integer' || kind === 'number') {
    if (typeof schema.minimum === 'number') {
      spec.minValue = kind === 'integer' ? Math.ceil(schema.minimum) : schema.minimum;
    }
    if (typeof schema.maximum === 'number') {
      spec.maxValue = kind === 'integer' ? Math.floor(schema.maximum) : schema.maximum;
    }
  }

  if (kind === 'string') {
    if (typeof schema.minLength === 'number') spec.minLength = Math.max(0, schema.minLength);
    if (typeof schema.maxLength === 'number') {
      spec.maxLength = Math.min(MAX_STRING_LENGTH, schema.maxLength);
    }
  }

  if (
    Array.isArray(schema.enum) &&
    (kind === 'string' || kind === 'integer' || kind === 'number')
  ) {
    const choices = schema.enum
      .filter((v) => v !== null && v !== undefined && typeof v !== 'object')
      .slice(0, MAX_CHOICES)
      .map((v) => ({
        name: truncate(String(v), MAX_DESCRIPTION),
        value: kind === 'string' ? String(v) : Number(v),
      }))
      .filter((c) => kind === 'string' || !Number.isNaN(c.value as number));
    if (choices.length > 0) spec.choices = choices;
  }

  if (kind === 'json') {
    spec.description = truncate(`${spec.description} (JSON)`, MAX_DESCRIPTION);
  }

  return spec;
}

/** Ensure a list of named items has unique names, suffixing duplicates. */
function dedupeNames(items: { name: string }[]): void {
  const seen = new Map<string, number>();
  for (const item of items) {
    const base = item.name;
    const count = seen.get(base) ?? 0;
    if (count > 0) {
      const suffix = `-${count + 1}`;
      item.name = `${base.slice(0, MAX_NAME - suffix.length)}${suffix}`;
    }
    seen.set(base, count + 1);
  }
}

/** Convert one MCP tool definition into a command spec. */
export function toCommandSpec(
  tool: ToolDefinition,
  options: { prefix?: string } = {},
): CommandSpec {
  const prefix = options.prefix ?? '';
  const name = sanitizeName(`${prefix}${tool.name}`, sanitizeName(tool.name, 'tool'));
  const description = describe(tool.description, tool.title, `Run the MDN "${tool.name}" tool.`);

  const properties = tool.inputSchema?.properties ?? {};
  const required = new Set(tool.inputSchema?.required ?? []);

  const specs = Object.entries(properties).map(([prop, schema]) =>
    toOptionSpec(prop, schema, required.has(prop)),
  );

  // Discord requires all required options to be listed before optional ones.
  const ordered = [...specs.filter((s) => s.required), ...specs.filter((s) => !s.required)].slice(
    0,
    MAX_OPTIONS,
  );
  dedupeNames(ordered);

  return { name, description, toolName: tool.name, options: ordered };
}

/** Convert a set of MCP tools into command specs with globally unique names. */
export function buildCommandSpecs(
  tools: ToolDefinition[],
  options: { prefix?: string } = {},
): CommandSpec[] {
  const specs = tools.map((tool) => toCommandSpec(tool, options));
  dedupeNames(specs);
  return specs;
}

/** Apply an option spec to an integer or number option (shared config). */
function configureNumericOption<T extends SlashCommandIntegerOption | SlashCommandNumberOption>(
  option: T,
  spec: OptionSpec,
): T {
  option.setName(spec.name).setDescription(spec.description).setRequired(spec.required);
  if (spec.minValue !== undefined) option.setMinValue(spec.minValue);
  if (spec.maxValue !== undefined) option.setMaxValue(spec.maxValue);
  if (spec.choices) {
    option.addChoices(...spec.choices.map((c) => ({ name: c.name, value: Number(c.value) })));
  }
  return option;
}

/** Render a command spec into a discord.js SlashCommandBuilder. */
export function buildSlashCommand(spec: CommandSpec): SlashCommandBuilder {
  const builder = new SlashCommandBuilder().setName(spec.name).setDescription(spec.description);

  for (const opt of spec.options) {
    switch (opt.kind) {
      case 'integer':
        builder.addIntegerOption((o) => configureNumericOption(o, opt));
        break;
      case 'number':
        builder.addNumberOption((o) => configureNumericOption(o, opt));
        break;
      case 'boolean':
        builder.addBooleanOption((o) =>
          o.setName(opt.name).setDescription(opt.description).setRequired(opt.required),
        );
        break;
      default:
        // 'string' and 'json' both render as a string option.
        builder.addStringOption((o) => {
          o.setName(opt.name).setDescription(opt.description).setRequired(opt.required);
          if (opt.minLength !== undefined) o.setMinLength(opt.minLength);
          if (opt.maxLength !== undefined) o.setMaxLength(opt.maxLength);
          if (opt.choices) {
            o.addChoices(...opt.choices.map((c) => ({ name: c.name, value: String(c.value) })));
          }
          return o;
        });
        break;
    }
  }

  return builder;
}
