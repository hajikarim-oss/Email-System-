// Smartlead live events used to be logged and dropped: the webhook receiver
// answered 200 and the open/reply/bounce never reached the analytics tables.
// This is the shared persistence path for both the Vercel receiver and the
// vite dev mirror:
//
//   1. bounce/unsubscribe addresses are suppressed immediately — even when no
//      Lead row matches — so a burnt address stops being mailed at volume;
//   2. the event is written to EmailEvent (idempotent: providerEventId is
//      unique and Smartlead retries deliveries, so a retry collides instead
//      of double-counting analytics);
//   3. only for a freshly inserted event, the Lead row is advanced (status,
//      counters, timestamps) — the same side effects nexus-outbound's
//      receiver performs, via plain SQL so both runtimes share one code path.
//
// Errors propagate: callers answer 503 so Smartlead retries instead of the
// event being lost. "no_lead" / "unsupported" mean respond 200, a retry
// cannot help.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pgQuery } from "./pg";
import { classifyReplyDeterministic } from "./automation/pipeline/replyClassifier";
import { classifyAndPersist } from "./automation/brain/pie/replyClassifierLLM";

export type SmartleadEventOutcome =
    // Row written (or already there on a retry).
    | "persisted"
    // No Lead matches the recipient address; retrying cannot help.
    | "no_lead"
    // Not a lead-level event we model (e.g. CAMPAIGN_STATUS_CHANGED).
    | "unsupported";

const EVENT_MAP: Record<string, string> = {
    EMAIL_SENT: "sent",
    FIRST_EMAIL_SENT: "sent",
    EMAIL_DELIVERED: "sent",
    EMAIL_OPEN: "opened",
    EMAIL_OPENED: "opened",
    EMAIL_LINK_CLICK: "clicked",
    EMAIL_CLICKED: "clicked",
    EMAIL_REPLY: "replied",
    EMAIL_REPLIED: "replied",
    EMAIL_BOUNCE: "bounced",
    EMAIL_BOUNCED: "bounced",
    LEAD_UNSUBSCRIBED: "unsubscribed",
};

/** Smartlead's event spellings -> the EmailEvent.eventType vocabulary. */
export function mapSmartleadEventType(raw: unknown): string | null {
    const key = String(raw || "").trim().toUpperCase();
    return EVENT_MAP[key] ?? null;
}

function deriveProviderEventId(payload: Record<string, any>, eventType: string, email: string): string {
    const explicit = payload.event_id || payload.id || payload.message_id || payload.webhook_id;
    if (explicit) return String(explicit);
    const ts = payload.timestamp ?? payload.created_at ?? payload.sent_at ?? Date.now();
    return `sl:${eventType}:${email}:${payload.email_campaign_id || payload.campaign_id || ""}:${ts}`;
}

/** HMAC-SHA256 over the raw body, hex digest — same scheme as nexus-outbound's receiver. */
export function verifySmartleadSignature(body: string, signature: string, secret: string): boolean {
    const expected = crypto.createHmac("sha256", secret).update(body).digest("hex");
    const bufA = Buffer.from(expected);
    const bufB = Buffer.from(signature);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

/** SMARTLEAD_WEBHOOK_SECRET from process.env, else the local .env files. */
export function resolveWebhookSecret(): string {
    const fromProcess = process.env.SMARTLEAD_WEBHOOK_SECRET?.trim();
    if (fromProcess) return fromProcess;
    const roots = [process.cwd(), path.resolve(process.cwd(), "..")];
    for (const root of roots) {
        for (const file of [".env.local", ".env"]) {
            try {
                const content = fs.readFileSync(path.join(root, file), "utf8");
                const match = content.match(/^\s*SMARTLEAD_WEBHOOK_SECRET\s*=\s*(.+)\s*$/m);
                if (match) {
                    const value = match[1].trim().replace(/^["']|["']$/g, "");
                    if (value) return value;
                }
            } catch {
                // no env file here
            }
        }
    }
    return "";
}

function isHardBounce(payload: Record<string, any>): boolean {
    return String(payload.bounce_type || payload.bounce_category || "hard").toLowerCase().includes("hard");
}

async function suppressEmail(email: string, reason: "HARD_BOUNCE" | "UNSUBSCRIBED"): Promise<void> {
    await pgQuery(
        `INSERT INTO "SuppressedEmail" ("id", "email", "reason", "source")
         VALUES (gen_random_uuid()::text, $1, $2, 'smartlead_webhook')
         ON CONFLICT ("email") DO UPDATE SET "reason" = EXCLUDED."reason"`,
        [email, reason],
    );
}

async function advanceLead(
    lead: { id: string; bounceCount: number },
    eventType: string,
    payload: Record<string, any>,
    email: string,
    now: string,
): Promise<void> {
    switch (eventType) {
        case "sent": {
            const stepRaw = payload.step ?? payload.sequence_number ?? payload.email_sequence_number;
            const step = Number.parseInt(String(stepRaw), 10);
            const stepTerm = Number.isNaN(step) ? "" : `, "lastStepSent" = GREATEST("lastStepSent", ${step})`;
            await pgQuery(
                `UPDATE "Lead" SET "totalMessages" = "totalMessages" + 1, "totalOutbound" = "totalOutbound" + 1,
                        "firstContactedAt" = COALESCE("firstContactedAt", $2::timestamptz),
                        "lastContactedAt" = $2::timestamptz, "updatedAt" = $2::timestamptz${stepTerm}
                 WHERE id = $1`,
                [lead.id, now],
            );
            return;
        }
        case "opened":
            await pgQuery(
                `UPDATE "Lead" SET "openCount" = "openCount" + 1,
                        "firstOpenAt" = COALESCE("firstOpenAt", $2::timestamptz),
                        "lastOpenAt" = $2::timestamptz,
                        "leadCategory" = CASE WHEN "leadCategory" IN ('UNCATEGORIZED', 'NOT_WORKING') THEN 'POTENTIAL' ELSE "leadCategory" END,
                        "updatedAt" = $2::timestamptz
                 WHERE id = $1`,
                [lead.id, now],
            );
            return;
        case "clicked":
            await pgQuery(
                `UPDATE "Lead" SET "clickCount" = "clickCount" + 1,
                        "leadCategory" = CASE WHEN "leadCategory" IN ('UNCATEGORIZED', 'NOT_WORKING') THEN 'POTENTIAL' ELSE "leadCategory" END,
                        "updatedAt" = $2::timestamptz
                 WHERE id = $1`,
                [lead.id, now],
            );
            return;
        case "replied": {
            const rawBody = (payload.reply_message && (payload.reply_message.text || payload.reply_message.html)) || payload.reply_body || payload.preview_text || "";
            const subject = payload.subject || "";
            const classification = classifyReplyDeterministic({
                text: rawBody,
                subject,
                contactEmail: email,
            });

            // True prospect engagement vs automated noise
            const isOOOorAuto = classification.dbClassification === 'OOO' || classification.dbClassification === 'AUTO_RESPONDER';
            const status = isOOOorAuto ? 'ACTIVE' : 'REPLIED';
            const leadCategory = isOOOorAuto ? 'NOT_WORKING' : 'WORKING';

            await pgQuery(
                `UPDATE "Lead" SET "status" = $2, "repliedAt" = $3::timestamptz,
                        "lastRepliedAt" = $3::timestamptz, "totalReplied" = "totalReplied" + 1,
                        "totalInbound" = "totalInbound" + 1, "leadCategory" = $4,
                        "replyClassification" = $5,
                        "updatedAt" = $3::timestamptz
                 WHERE id = $1`,
                [lead.id, status, now, leadCategory, classification.dbClassification],
            );
            return;
        }
        case "bounced": {
            const newCount = lead.bounceCount + 1;
            const hard = isHardBounce(payload) || newCount >= 3;
            await pgQuery(
                `UPDATE "Lead" SET "bounceCount" = $2, "bounceType" = $3,
                        "lastBouncedAt" = $4::timestamptz, "totalBounced" = "totalBounced" + 1,
                        ${hard ? `"status" = 'BOUNCED',` : ""} "updatedAt" = $4::timestamptz
                 WHERE id = $1`,
                [lead.id, newCount, hard ? "hard" : "soft", now],
            );
            return;
        }
        case "unsubscribed":
            await pgQuery(
                `UPDATE "Lead" SET "status" = 'UNSUBSCRIBED', "unsubscribedAt" = $2::timestamptz,
                        "updatedAt" = $2::timestamptz
                 WHERE id = $1`,
                [lead.id, now],
            );
            return;
        default:
            void email;
    }
}

// Concurrency limiter for high-volume webhook ingestion (5,000–10,000 events/day)
// Ensures webhook bursts never exhaust the database connection pool.
const MAX_CONCURRENT_WRITES = 5;
let activeWrites = 0;
const writeQueue: (() => void)[] = [];

function acquireWriteLock(): Promise<void> {
    if (activeWrites < MAX_CONCURRENT_WRITES) {
        activeWrites++;
        return Promise.resolve();
    }
    return new Promise((resolve) => writeQueue.push(resolve));
}

function releaseWriteLock(): void {
    activeWrites--;
    if (writeQueue.length > 0) {
        activeWrites++;
        const next = writeQueue.shift();
        next?.();
    }
}

/**
 * Record one Smartlead webhook delivery. Throws on database failure so the
 * caller can answer 503 and let Smartlead retry (safe: everything is
 * idempotent).
 */
export async function recordSmartleadEvent(payload: Record<string, any>): Promise<SmartleadEventOutcome> {
    const rawType = String(payload.event_type || payload.type || "").toUpperCase();
    if (rawType === "CAMPAIGN_STATUS_CHANGED" || rawType === "CAMPAIGN_COMPLETED" || rawType === "CAMPAIGN_STOPPED") {
        const campaignId = payload.email_campaign_id || payload.campaign_id;
        const status = payload.status || payload.campaign_status;
        if (campaignId && status) {
            const mapped = ["COMPLETED", "STOPPED", "DONE"].includes(String(status).toUpperCase())
                ? "COMPLETED"
                : String(status).toUpperCase() === "PAUSED" ? "PAUSED" : "ACTIVE";
            await pgQuery(
                `UPDATE "Campaign" SET status = $1, "updatedAt" = NOW() WHERE "providerCampaignId" = $2`,
                [mapped, String(campaignId)]
            );
            return "persisted";
        }
    }

    const eventType = mapSmartleadEventType(payload.event_type || payload.type);
    if (!eventType) return "unsupported";

    const email = String(
        payload.email ||
        payload.lead_email ||
        payload.to_email ||
        payload.lead?.email ||
        payload.recipient_email ||
        ""
    ).toLowerCase().trim();
    if (!email) return "unsupported";

    const now = new Date().toISOString();

    await acquireWriteLock();
    try {
        // Protect the sending pool first: hard bounces and unsubscribes leave the
        // address pool even when no Lead row exists for the recipient.
        if (eventType === "unsubscribed") {
            await suppressEmail(email, "UNSUBSCRIBED");
        } else if (eventType === "bounced" && isHardBounce(payload)) {
            await suppressEmail(email, "HARD_BOUNCE");
        }

        const providerLeadId = payload.lead_id || payload.provider_lead_id || payload.lead?.id;
        const providerCampaignId = payload.email_campaign_id || payload.campaign_id;
        let lead: { id: string; bounceCount: number } | undefined;

        if (providerLeadId) {
            const byProvider = await pgQuery<{ id: string; bounceCount: number }>(
                `SELECT id, "bounceCount" FROM "Lead" WHERE "providerLeadId" = $1 LIMIT 1`,
                [String(providerLeadId)],
            );
            lead = byProvider[0];
        }

        if (!lead && providerCampaignId) {
            const byCampaignAndEmail = await pgQuery<{ id: string; bounceCount: number }>(
                `SELECT l.id, l."bounceCount"
                 FROM "Lead" l
                 JOIN "Campaign" c ON c.id = l."campaignId"
                 WHERE lower(l."email") = $1 AND (c."providerCampaignId" = $2 OR c.id = $2)
                 ORDER BY (CASE WHEN l."brandId" IS NOT NULL THEN 0 ELSE 1 END), l."createdAt" DESC
                 LIMIT 1`,
                [email, String(providerCampaignId)],
            );
            lead = byCampaignAndEmail[0];
        }

        if (!lead) {
            const byEmail = await pgQuery<{ id: string; bounceCount: number }>(
                `SELECT id, "bounceCount" FROM "Lead"
                 WHERE lower("email") = $1
                 ORDER BY (CASE WHEN "brandId" IS NOT NULL THEN 0 ELSE 1 END), "createdAt" DESC
                 LIMIT 1`,
                [email],
            );
            lead = byEmail[0];
        }

        // If lead doesn't exist yet but belongs to a known campaign, auto-create it so events are never dropped
        if (!lead && providerCampaignId) {
            const campaignRows = await pgQuery<{ id: string; userId: string }>(
                `SELECT id, "userId" FROM "Campaign" WHERE "providerCampaignId" = $1 OR id = $1 LIMIT 1`,
                [String(providerCampaignId)],
            );
            if (campaignRows.length > 0) {
                const camp = campaignRows[0];
                const leadId = crypto.randomUUID();
                const firstName = String(payload.first_name || payload.lead?.first_name || email.split("@")[0] || "").slice(0, 100);
                const lastName = String(payload.last_name || payload.lead?.last_name || "").slice(0, 100);
                await pgQuery(
                    `INSERT INTO "Lead" (id, "campaignId", email, "firstName", "lastName", "providerLeadId", source, status, "createdAt", "updatedAt")
                     VALUES ($1, $2, $3, $4, $5, $6, 'smartlead', 'ACTIVE', NOW(), NOW())
                     ON CONFLICT DO NOTHING`,
                    [leadId, camp.id, email, firstName, lastName, providerLeadId ? String(providerLeadId) : null],
                );
                const refetch = await pgQuery<{ id: string; bounceCount: number }>(
                    `SELECT id, "bounceCount" FROM "Lead" WHERE lower("email") = $1 AND "campaignId" = $2 LIMIT 1`,
                    [email, camp.id],
                );
                lead = refetch[0];
            }
        }

        if (!lead) return "no_lead";

        if (providerLeadId) {
            await pgQuery(
                `UPDATE "Lead" SET "providerLeadId" = $1 WHERE id = $2 AND "providerLeadId" IS NULL`,
                [String(providerLeadId), lead.id],
            );
        }

        const fromEmail = String(payload.from_email || payload.sender_email || payload.from || "").toLowerCase().trim() || null;
        const providerEventId = deriveProviderEventId(payload, eventType, email);

        const inserted = await pgQuery<{ id: string }>(
            `INSERT INTO "EmailEvent" ("id", "leadId", "eventType", "providerEventId", "fromEmail", "rawPayload")
             VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5::json)
             ON CONFLICT ("providerEventId") DO NOTHING
             RETURNING id`,
            [lead.id, eventType, providerEventId, fromEmail, JSON.stringify(payload)],
        );
        // Duplicate delivery: the lead was already advanced by the first one.
        if (inserted.length === 0) return "persisted";

        await advanceLead(lead, eventType, payload, email, now);

        // Keep Campaign aggregate counters in sync on every freshly persisted event
        const campColMap: Record<string, string> = {
            sent: '"sentCount"',
            opened: '"openCount"',
            clicked: '"clickCount"',
            replied: '"replyCount"',
            bounced: '"bounceCount"',
        };
        const campCol = campColMap[eventType];
        if (campCol) {
            await pgQuery(
                `UPDATE "Campaign" c
                 SET ${campCol} = COALESCE(c.${campCol}, 0) + 1,
                     "countersUpdatedAt" = NOW(),
                     "updatedAt" = NOW()
                 FROM "Lead" l
                 WHERE l.id = $1 AND c.id = l."campaignId"`,
                [lead.id],
            ).catch((err: any) => console.warn("[smartleadWebhook] Campaign counter sync warning:", err?.message));
        }

        // DQ-02: Direct reply attachment to originating DraftGeneration row
        if (eventType === "replied" && inserted[0]?.id) {
            const rawBody = (payload.reply_message && (payload.reply_message.text || payload.reply_message.html)) || payload.reply_body || payload.preview_text || "";
            const subject = payload.subject || "";
            const classification = classifyReplyDeterministic({
                text: rawBody,
                subject,
                contactEmail: email,
            });
            const seqStep = Number.parseInt(String(payload.sequence_number || payload.step || 1), 10) || 1;
            await pgQuery(
                `UPDATE "DraftGeneration"
                 SET "repliedEventId" = $1, "replyClassification" = $2
                 WHERE ("leadId" = $3 OR lower("leadEmail") = $5) AND "sequenceStep" = $4`,
                [inserted[0].id, classification.dbClassification, lead.id, seqStep, email]
            ).catch((err: any) => console.warn('[smartleadWebhook] DQ-02 attachment warning:', err?.message));

            // L7: persist the reply into the Replica-3 learning store so the
            // feedback loop accumulates data over time. Best-effort and
            // deterministic-only (noLLM) — a store failure or model latency must
            // never break the webhook's idempotent retry contract.
            try {
                await classifyAndPersist(
                    {
                        text: rawBody,
                        subject,
                        contactEmail: email,
                        leadId: lead.id,
                        campaignId: providerCampaignId ? String(providerCampaignId) : null,
                        sequenceStep: seqStep,
                        repliedEventId: inserted[0].id,
                    },
                    { noLLM: true },
                );
            } catch (err: any) {
                console.warn('[smartleadWebhook] L7 learning-store persist warning:', err?.message);
            }
        }

        return "persisted";
    } finally {
        releaseWriteLock();
    }
}
