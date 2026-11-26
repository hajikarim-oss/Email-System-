#!/usr/bin/env npx tsx
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";

// Ensure working directory and .env are loaded even when Claude Desktop spawns from "/"
const SCRIPT_DIR =
    typeof __dirname !== "undefined"
        ? __dirname
        : process.argv[1]
          ? path.dirname(path.resolve(process.argv[1]))
          : path.join(process.cwd(), "server/mcp");
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, "../..");
try {
    process.chdir(PROJECT_ROOT);
} catch {}

try {
    const envPath = path.join(PROJECT_ROOT, ".env");
    if (fs.existsSync(envPath)) {
        for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const eq = trimmed.indexOf("=");
            if (eq > 0) {
                const k = trimmed.slice(0, eq).trim();
                const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
                if (!process.env[k]) process.env[k] = v;
            }
        }
    }
} catch {}

// Ensure local port 5433 SSH tunnel to tbm_prod is active when launched from Claude Desktop
function ensureTunnel(): Promise<void> {
    return new Promise((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: 5433 });
        sock.setTimeout(1000);
        sock.on("connect", () => {
            sock.destroy();
            resolve();
        });
        const startTunnel = () => {
            sock.destroy();
            try {
                const keyPath = path.join(process.env.HOME || "/Users/tbmmonkey", ".ssh/tbm_tunnel_ed25519");
                const child = spawn(
                    "/usr/bin/ssh",
                    [
                        "-f",
                        "-N",
                        "-L",
                        "5433:127.0.0.1:5432",
                        "-i",
                        keyPath,
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ServerAliveInterval=30",
                        "tunnel@201.18.217.65",
                    ],
                    { stdio: "ignore", detached: true },
                );
                child.unref();
                setTimeout(resolve, 1200);
            } catch {
                resolve();
            }
        };
        sock.on("error", startTunnel);
        sock.on("timeout", startTunnel);
    });
}

async function main() {
    await ensureTunnel();
    const indexFilePath = path.join(SCRIPT_DIR, "index.ts");
    let lastMtime = 0;
    const loadMcpModule = (): typeof import("./index") => {
        try {
            const stat = fs.statSync(indexFilePath);
            if (lastMtime && stat.mtimeMs !== lastMtime) {
                for (const k of Object.keys(require.cache)) {
                    if (k.includes("/server/mcp/index")) delete require.cache[k];
                }
            }
            lastMtime = stat.mtimeMs;
        } catch {}
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return require("./index") as typeof import("./index");
    };
    loadMcpModule();

    const rl = readline.createInterface({
        input: process.stdin,
        terminal: false,
    });

    function writeRpc(payload: Record<string, any>) {
        process.stdout.write(`${JSON.stringify(payload)}\n`);
    }

    let pendingCount = 0;
    let stdinClosed = false;
    const maybeExit = () => {
        if (stdinClosed && pendingCount === 0) {
            setTimeout(() => process.exit(0), 20);
        }
    };

    rl.on("close", () => {
        stdinClosed = true;
        maybeExit();
    });

    rl.on("line", async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        pendingCount++;
        let rpc: any;
        try {
            rpc = JSON.parse(trimmed);
        } catch {
            writeRpc({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
            pendingCount--;
            maybeExit();
            return;
        }

        const { id = null, method, params = {} } = rpc;

        try {
            if (method === "initialize") {
                writeRpc({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        protocolVersion: params?.protocolVersion || "2024-11-05",
                        capabilities: { tools: { listChanged: false } },
                        serverInfo: { name: "tbm-outreach-master-mcp", version: "2.0.0" },
                    },
                });
                return;
            }

            if (method === "notifications/initialized") {
                return;
            }

            if (method === "ping") {
                writeRpc({ jsonrpc: "2.0", id, result: {} });
                return;
            }

            if (method === "tools/list") {
                const { MCP_TOOLS } = loadMcpModule();
                writeRpc({
                    jsonrpc: "2.0",
                    id,
                    result: { tools: MCP_TOOLS },
                });
                return;
            }

            if (method === "tools/call") {
                const { executeMcpTool } = loadMcpModule();
                const toolName = String(params?.name || "");
                const toolArgs = (params?.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
                    string,
                    any
                >;
                const output = await executeMcpTool(toolName, toolArgs);
                writeRpc({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
                        isError: false,
                    },
                });
                return;
            }

            if (id !== null) {
                writeRpc({
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32601, message: `Method not found: ${method}` },
                });
            }
        } catch (err: any) {
            writeRpc({
                jsonrpc: "2.0",
                id,
                result: {
                    content: [{ type: "text", text: JSON.stringify({ error: err?.message || "Tool execution failed" }) }],
                    isError: true,
                },
            });
        } finally {
            pendingCount--;
            maybeExit();
        }
    });
}

main();
