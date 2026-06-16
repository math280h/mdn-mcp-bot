import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { logger } from './logger';

/** A single tool as reported by the MCP server's `tools/list`. */
export type McpTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];

/** The result of an MCP `tools/call`. */
export type McpCallResult = Awaited<ReturnType<Client['callTool']>>;

export interface McpManagerOptions {
  /** Base URL of the MCP server (Streamable HTTP transport). */
  url: string;
  /** Extra HTTP headers sent with every request (e.g. analytics opt-out). */
  headers?: Record<string, string>;
  /** Invoked when the server pushes a `notifications/tools/list_changed`. */
  onToolsChanged?: () => void;
}

/**
 * Owns the MCP client connection lifecycle, exposing tool discovery
 * ({@link listTools}) and invocation ({@link callTool}) with automatic reconnect.
 */
export class McpManager {
  private client: Client | null = null;
  private connecting: Promise<void> | null = null;

  constructor(private readonly options: McpManagerOptions) {}

  /** Connect to the server, de-duplicating concurrent connect attempts. */
  async connect(): Promise<void> {
    if (this.client) return;
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    const client = new Client({ name: 'mdn-discord', version: '1.0.0' }, { capabilities: {} });

    client.onerror = (error) => logger.error({ error }, 'MCP client error');
    if (this.options.onToolsChanged) {
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        this.options.onToolsChanged?.();
      });
    }

    const transport = new StreamableHTTPClientTransport(new URL(this.options.url), {
      requestInit: this.options.headers ? { headers: this.options.headers } : undefined,
    });

    await client.connect(transport);
    this.client = client;
  }

  private async ensureClient(): Promise<Client> {
    if (!this.client) await this.connect();
    if (!this.client) throw new Error('MCP client is not connected');
    return this.client;
  }

  /** Identity (name/version) reported by the server, once connected. */
  serverInfo() {
    return this.client?.getServerVersion();
  }

  /** List every tool the server currently exposes. */
  async listTools(): Promise<McpTool[]> {
    const client = await this.ensureClient();
    const { tools } = await client.listTools();
    return tools;
  }

  /** Invoke a tool by name, reconnecting once if the transport has dropped. */
  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    try {
      const client = await this.ensureClient();
      return await client.callTool({ name, arguments: args });
    } catch (error) {
      logger.warn({ error, tool: name }, 'MCP tool call failed; reconnecting and retrying once');
      await this.reconnect();
      const client = await this.ensureClient();
      return client.callTool({ name, arguments: args });
    }
  }

  private async reconnect(): Promise<void> {
    await this.close();
    await this.connect();
  }

  /** Tear down the connection. Safe to call multiple times. */
  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      await client.close();
    } catch (error) {
      logger.warn({ error }, 'Error while closing MCP client');
    }
  }
}
