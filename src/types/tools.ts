import type { Tool as McpTool } from '@modelcontextprotocol/server';

/** A JSON Schema object as tool definitions write it (`as const` enums and shared property maps included). */
type ToolSchemaObject = { type: 'object'; properties?: Record<string, object>; required?: string[]; [key: string]: unknown };

/**
 * A tool definition as the tool modules declare it: the SDK's `Tool`, with input and output schemas typed as plain
 * JSON Schema objects. The SDK types schema values as mutable JSON, which `as const` enums and `Record<string, object>`
 * property maps do not satisfy; at runtime they are the same JSON, and server.ts hands them to the SDK unchanged.
 */
export type Tool = Omit<McpTool, 'inputSchema' | 'outputSchema'> & { inputSchema: ToolSchemaObject; outputSchema?: ToolSchemaObject };

export type ToolResponse = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

export type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

export type ToolHandlerMap = Record<string, ToolHandler>;

export function pickFields(args: Record<string, unknown>, allowed: string[]): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of allowed) {
    if (args[key] !== undefined) body[key] = args[key];
  }
  return body;
}
