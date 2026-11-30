import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Ctx } from "../../src/ctx";
import { createApp } from "../../src/http/app";

/** Serves the application on a free port. It also sets `ctx.config.hubUrl` to the real address. */
export async function startTestServer(ctx: Ctx): Promise<{ url: string; close(): Promise<void> }> {
    const server = serve({ fetch: createApp(ctx).fetch, port: 0, hostname: "127.0.0.1" }) as Server;
    await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ctx.config.hubUrl = url;
    return {
        url,
        close: () =>
            new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
                server.closeAllConnections();
            }),
    };
}

/** An MCP client that is connected to `<url>/mcp` with a bearer token. */
export async function connect(url: string, token: string): Promise<Client> {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
    );
    return client;
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

/** Calls a tool and returns the reply object. It throws when the tool returns an error. */
export async function call(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
    const result = await callRaw(client, name, args);
    const text = result.content[0]?.text ?? "";
    if (result.isError) throw new Error(`tool ${name} failed: ${text}`);
    return JSON.parse(text);
}

/** Calls a tool and returns the raw result. */
export async function callRaw(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}
