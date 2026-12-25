// Minimal stateless MCP server: initialize, ping, tools/list, tools/call.
// No imports, so the evals run exactly this code without npm install. The older
// full-access server at /api/mcp uses the SDK instead.

// Newest first. Clients on the later 2026-07-28 revision fall back to
// `initialize` when a server answers them with a plain 400.
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// Revisions before 2025-06-18 allow batches. Capped because every entry can
// cost database reads.
const MAX_BATCH = 20;

export interface IntegerArg {
  description: string;
  default: number;
  max: number;
}

export interface ReadTool<Context> {
  name: string;
  title: string;
  description: string;
  // Every argument is an optional whole number from 1 to `max`.
  args: Record<string, IntegerArg>;
  run: (context: Context, args: Record<string, number>) => Promise<unknown>;
}

// Thrown by a tool to tell the client something useful. Any other error is
// logged and replaced with a generic message.
export class ToolError extends Error {}

const INSTRUCTIONS =
  "Read-only access to one person's FitTrack Pro data: plan, weight, food, workouts, habits and calorie deficit. " +
  'Weights are in lb and energy in kcal. Null means unknown, not zero: days without data are never counted as zeros. ' +
  'Nothing can be changed through this server.';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

function describeTool<Context>(tool: ReadTool<Context>) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(Object.entries(tool.args).map(([name, arg]) => [
        name, { type: 'integer', minimum: 1, maximum: arg.max, default: arg.default, description: arg.description },
      ])),
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
}

function parseArgs(spec: Record<string, IntegerArg>, given: Json): Record<string, number> {
  const unknown = Object.keys(given).filter((name) => !Object.hasOwn(spec, name));
  if (unknown.length) {
    const known = Object.keys(spec);
    throw new ToolError(`Unknown argument: ${unknown.join(', ')}. ${known.length ? `Allowed: ${known.join(', ')}.` : 'This tool takes no arguments.'}`);
  }
  return Object.fromEntries(Object.entries(spec).map(([name, arg]) => {
    const value = given[name] === undefined ? arg.default : given[name];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > arg.max) {
      throw new ToolError(`"${name}" must be a whole number from 1 to ${arg.max}.`);
    }
    return [name, value];
  }));
}

async function callTool<Context>(tool: ReadTool<Context>, given: Json, context: Context) {
  const text = (value: string) => [{ type: 'text', text: value }];
  try {
    return { content: text(JSON.stringify(await tool.run(context, parseArgs(tool.args, given)))), isError: false };
  } catch (err) {
    // Bad arguments come back as a tool error rather than a protocol error, so
    // the model sees the message and can correct itself.
    if (err instanceof ToolError) return { content: text(err.message), isError: true };
    console.error(`[mcp-read] ${tool.name} failed:`, err);
    return { content: text('FitTrack could not read this data right now. Please try again.'), isError: true };
  }
}

// Null means nothing to send back (a notification, or a client's response).
async function handleMessage<Context>(message: unknown, tools: ReadTool<Context>[], context: Context) {
  if (!isObject(message) || message.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid request');
  const { id, method } = message;
  if (typeof method !== 'string') {
    return 'result' in message || 'error' in message ? null : rpcError(null, -32600, 'Invalid request');
  }
  if (id === undefined) return null;
  if (typeof id !== 'string' && typeof id !== 'number') return rpcError(null, -32600, 'Invalid request id');
  if (message.params !== undefined && !isObject(message.params)) return rpcError(id, -32602, 'params must be an object');
  const params = message.params ?? {};
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.find((v) => v === params.protocolVersion) ?? PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'fittrack-pro-readonly', title: 'FitTrack Pro (read-only)', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: tools.map(describeTool) });
    case 'tools/call': {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      const given = params.arguments ?? {};
      if (!isObject(given)) return rpcError(id, -32602, 'arguments must be an object');
      return reply(await callTool(tool, given, context));
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// Turns one POST into an HTTP status and JSON body (null = no body). The caller
// has already authenticated the request.
export async function handleMcpPost<Context>(
  { body, protocolVersion, tools, context }: {
    body: string; protocolVersion: string | null; tools: ReadTool<Context>[]; context: Context;
  },
): Promise<{ status: number; body: unknown }> {
  if (protocolVersion && !PROTOCOL_VERSIONS.includes(protocolVersion)) {
    return { status: 400, body: rpcError(null, -32600, `Unsupported MCP-Protocol-Version. Supported: ${PROTOCOL_VERSIONS.join(', ')}`) };
  }
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return { status: 400, body: rpcError(null, -32700, 'Body is not valid JSON') };
  }

  if (Array.isArray(message)) {
    if (message.length === 0 || message.length > MAX_BATCH) {
      return { status: 400, body: rpcError(null, -32600, `A batch must have 1 to ${MAX_BATCH} messages`) };
    }
    const replies = [];
    for (const item of message) {
      const response = await handleMessage(item, tools, context);
      if (response) replies.push(response);
    }
    return replies.length ? { status: 200, body: replies } : { status: 202, body: null };
  }

  const response = await handleMessage(message, tools, context);
  if (!response) return { status: 202, body: null };
  // Only a message that couldn't be read at all has a null id.
  return { status: response.id === null ? 400 : 200, body: response };
}
