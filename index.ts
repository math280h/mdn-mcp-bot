import {
  type ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  type Interaction,
  MessageFlags,
  REST,
  Routes,
} from 'discord.js';
import { config } from './config';
import { Emoji } from './emoji';
import { type FormatOptions, formatToolResult } from './format';
import { logger } from './logger';
import { McpManager, type McpTool } from './mcp';
import { buildCommandSpecs, buildSlashCommand, type CommandSpec } from './schema';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Maps the currently-deployed Discord command name -> the tool it invokes.
const registry = new Map<string, CommandSpec>();
// The command/option that fetches a doc, so search results can link to it.
let docCommand: FormatOptions['docCommand'];
// Hash of the last deployed tool set, so we only re-deploy when something changes.
let lastToolsHash = '';

const rest = new REST().setToken(config.discordToken);

// Never let tool output (third-party MCP content) trigger @everyone/role/user
// pings; this bot only posts documentation and never needs to mention anyone.
const client = new Client({
  intents: [GatewayIntentBits.Guilds],
  allowedMentions: { parse: [] },
});

const mcp = new McpManager({
  url: config.mcpUrl,
  headers: config.optOutAnalytics ? { 'X-Moz-1st-Party-Data-Opt-Out': '1' } : undefined,
  onToolsChanged: () => {
    logger.info('Received tools/list_changed notification; refreshing commands');
    void refreshCommands('notification');
  },
});

/** Stable fingerprint of the tool set used to detect changes worth redeploying. */
function hashTools(tools: McpTool[]): string {
  return JSON.stringify(
    [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
  );
}

/**
 * Discover the MCP tools and, when they differ from what is currently deployed,
 * regenerate and re-register the Discord slash commands.
 */
async function refreshCommands(reason: string): Promise<void> {
  let tools: McpTool[];
  try {
    tools = await mcp.listTools();
  } catch (error) {
    logger.error({ error, reason }, 'Failed to list MCP tools');
    return;
  }

  const hash = hashTools(tools);
  if (hash === lastToolsHash) {
    logger.debug({ reason, toolCount: tools.length }, 'Tool list unchanged; nothing to deploy');
    return;
  }

  const specs = buildCommandSpecs(tools, { prefix: config.commandPrefix });
  const body = specs.map((spec) => buildSlashCommand(spec).toJSON());

  try {
    const route = config.guildId
      ? Routes.applicationGuildCommands(config.discordClientId, config.guildId)
      : Routes.applicationCommands(config.discordClientId);
    await rest.put(route, { body });
  } catch (error) {
    logger.error({ error, reason }, 'Failed to deploy slash commands');
    return;
  }

  registry.clear();
  for (const spec of specs) registry.set(spec.name, spec);

  // Identify the doc-fetching command (the one that takes a `path`) so search
  // results can suggest it. Resolved from the live registry, so it honors any
  // command prefix and survives the tool being renamed.
  const docSpec = specs.find((spec) => spec.options.some((option) => option.propName === 'path'));
  const pathOption = docSpec?.options.find((option) => option.propName === 'path');
  docCommand = docSpec && pathOption ? { name: docSpec.name, option: pathOption.name } : undefined;

  lastToolsHash = hash;

  logger.info(
    {
      reason,
      scope: config.guildId ? `guild:${config.guildId}` : 'global',
      commands: specs.map((s) => `/${s.name} -> ${s.toolName}`),
    },
    `Deployed ${specs.length} MDN command(s)`,
  );
}

/** Read interaction options into the argument object expected by the MCP tool. */
function collectArguments(
  interaction: ChatInputCommandInteraction,
  spec: CommandSpec,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const opt of spec.options) {
    const value = readOption(interaction, opt);
    if (value !== null && value !== undefined) args[opt.propName] = value;
  }
  return args;
}

/** Read a single option's value according to its kind. */
function readOption(interaction: ChatInputCommandInteraction, opt: CommandSpec['options'][number]) {
  switch (opt.kind) {
    case 'integer':
      return interaction.options.getInteger(opt.name);
    case 'number':
      return interaction.options.getNumber(opt.name);
    case 'boolean':
      return interaction.options.getBoolean(opt.name);
    case 'json': {
      const value = interaction.options.getString(opt.name);
      return value === null ? null : tryParseJson(value);
    }
    default:
      return interaction.options.getString(opt.name);
  }
}

/** Parse a JSON string, falling back to the raw string so the server can validate. */
function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

client.on(Events.InteractionCreate, async (interaction: Interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const spec = registry.get(interaction.commandName);
  if (!spec) {
    logger.warn({ command: interaction.commandName }, 'No tool mapped to this command');
    return;
  }

  logger.info(
    {
      command: interaction.commandName,
      tool: spec.toolName,
      user: interaction.user.username,
      userId: interaction.user.id,
      guildId: interaction.guildId,
    },
    'Command invoked',
  );

  await interaction.deferReply();
  const args = collectArguments(interaction, spec);

  try {
    const result = await mcp.callTool(spec.toolName, args);
    const formatted = formatToolResult(result, { docCommand });
    const flags = formatted.suppressEmbeds ? MessageFlags.SuppressEmbeds : undefined;
    const [first = '', ...rest] = formatted.messages;
    await interaction.editReply({ content: first, flags });
    for (const message of rest) {
      await interaction.followUp({ content: message, flags });
    }
  } catch (error) {
    logger.error(
      { error, command: interaction.commandName, tool: spec.toolName },
      'Tool call failed',
    );
    await interaction.editReply({
      content: `${Emoji.Error} Failed to run \`${spec.toolName}\`. Please try again later.`,
    });
  }
});

client.once(Events.ClientReady, (ready) => {
  logger.info(
    { user: ready.user.tag, guilds: ready.guilds.cache.size },
    `${Emoji.Robot} MDN bot is ready`,
  );
});

client.on(Events.Error, (error) => logger.error({ error }, 'Discord client error'));

/** Connect to the MDN MCP server, retrying with exponential backoff. */
async function connectMcpWithRetry(maxAttempts = 5): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await mcp.connect();
      const info = mcp.serverInfo();
      logger.info(
        { server: info?.name, version: info?.version, url: config.mcpUrl },
        'Connected to MDN MCP server',
      );
      return;
    } catch (error) {
      const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1));
      logger.error({ error, attempt, maxAttempts, retryInMs: delay }, 'MCP connection failed');
      if (attempt === maxAttempts) {
        logger.error('Giving up connecting to the MDN MCP server');
        process.exit(1);
      }
      await sleep(delay);
    }
  }
}

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'Shutting down');
  await mcp.close();
  client.destroy();
  process.exit(0);
}

process.on('unhandledRejection', (error) => logger.error({ error }, 'Unhandled promise rejection'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await connectMcpWithRetry();
await refreshCommands('startup');
setInterval(() => void refreshCommands('poll'), config.refreshIntervalMs);
await client.login(config.discordToken);
