import * as fs from "node:fs";
import * as path from "node:path";
import pg, { Pool } from "pg";
import type { QueryFn } from "./types";

// PostgreSQL "timestamp without time zone" (OID 1114) columns in this schema
// store UTC timestamps. Parse them explicitly as UTC so Node processes running
// in IST (or any local timezone) never shift timestamps by the local offset.
pg.types.setTypeParser(1114, (str: string) => {
    if (!str) return null as unknown as Date;
    const iso = str.includes("T") ? str : str.replace(" ", "T");
    return new Date(/(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(iso) ? iso : `${iso}Z`);
});

const currentDir = typeof __dirname !== "undefined"
    ? __dirname
    : process.cwd();

let pool: Pool | null = null;

function readEnvFile(file: string): string | null {
    try {
        const content = fs.readFileSync(file, "utf8");
        const writeMatch = content.match(/^\s*MASTER_WRITE_DATABASE_URL\s*=\s*(.+)\s*$/m);
        if (writeMatch && writeMatch[1].trim()) {
            return writeMatch[1].trim().replace(/^["']|["']$/g, "") || null;
        }
        const match = content.match(/^\s*DATABASE_URL\s*=\s*(.+)\s*$/m);
        if (!match) return null;
        return match[1].trim().replace(/^["']|["']$/g, "") || null;
    } catch {
        return null;
    }
}

export function resolveDatabaseUrl(): string | null {
    if (process.env.MASTER_WRITE_DATABASE_URL) return process.env.MASTER_WRITE_DATABASE_URL;
    if (process.env.DATABASE_URL) return process.env.DATABASE_URL;

    const roots = [
        process.cwd(),
        path.resolve(process.cwd(), ".."),
        path.resolve(process.cwd(), "web"),
        path.resolve(process.cwd(), "nexus-outbound"),
        path.resolve(currentDir, ".."),
        path.resolve(currentDir, "../web"),
        path.resolve(currentDir, "../nexus-outbound"),
    ];
    for (const root of roots) {
        for (const file of [".env.local", ".env"]) {
            const value = readEnvFile(path.join(root, file));
            if (value) return value;
        }
    }
    return null;
}

export class DatabaseUnavailableError extends Error {
    constructor(message = "DATABASE_URL is not configured") {
        super(message);
        this.name = "DatabaseUnavailableError";
    }
}

export function getPool(): Pool {
    if (pool) return pool;

    const url = resolveDatabaseUrl();
    if (!url) throw new DatabaseUnavailableError();

    // The Supabase pooler terminates TLS with a certificate Node does not trust
    // out of the box, and pg >= 8.23 treats sslmode=require as verify-full.
    // Honour an explicit sslmode=require by skipping chain verification, which
    // is the documented setup for this pooler.
    const parsed = new URL(url);
    const sslmode = parsed.searchParams.get("sslmode");
    const useSsl = Boolean(sslmode) && sslmode !== "disable";
    if (useSsl) parsed.searchParams.delete("sslmode");

    pool = new Pool({
        connectionString: parsed.toString(),
        ssl: useSsl ? { rejectUnauthorized: false } : undefined,
        max: 2,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 30_000,
    });

    // Supabase transaction pooler resets idle TLS sockets periodically (ECONNRESET).
    // An error listener is mandatory so pg does not crash the Node process on idle disconnects.
    (pool as any).on?.("error", (err: any) => {
        console.warn("[pgPool] Idle client connection closed by pooler (handled safely):", err?.message);
    });

    return pool;
}

// High Availability DB Cluster Integration
import { clusterManager, clusterQuery } from "./dbCluster";

export { clusterManager, clusterQuery };

/**
 * Cluster-aware pgQuery:
 * - Read queries run on current active Leader with transparent auto-failover to Replica 2 (Standby) on error.
 * - Write queries (mutations) execute on Leader and replicate continuously to Replica 2 & Replica 3.
 */
export const pgQuery: QueryFn = async <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    return clusterQuery<T>(sql, params);
};

/**
 * Runs a callback inside a dedicated PostgreSQL transaction with transaction-local
 * Row-Level Security context (`SET LOCAL app.workspace_id = $1`).
 * Safe with transaction-level connection pooling because `set_config(..., true)`
 * is strictly scoped to this transaction and never leaks across pooled clients.
 */
export async function withTenantTransaction<T>(
    workspaceId: string,
    fn: (txQuery: QueryFn) => Promise<T>
): Promise<T> {
    const cleanWs = String(workspaceId || "").trim();
    if (!cleanWs) {
        throw new Error("withTenantTransaction requires a non-empty workspaceId");
    }
    const client = await getPool().connect();
    try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [cleanWs]);
        const txQuery: QueryFn = async <R = Record<string, any>>(sql: string, params: unknown[] = []): Promise<R[]> => {
            const res = await client.query(sql, params);
            return (res.rows || []) as R[];
        };
        const result = await fn(txQuery);
        await client.query("COMMIT");
        return result;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

