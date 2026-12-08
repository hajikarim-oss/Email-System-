-- ============================================================================
-- Phase 1 Migration: NODD MEN Workspace (org_nodd_men), Identity Resolution,
-- Provenance & Verification Columns, Audit Events, and PostgreSQL RLS.
-- Strictly scoped to Phase 1-4 (Creator Scouting & Workspace ONLY).
-- ============================================================================

-- 1. Provision NODD MEN Workspace in "Team" and grant MASTER users access
INSERT INTO "Team" ("id", "name", "description", "createdAt", "updatedAt")
VALUES (
    'team_nodd_men',
    'NODD MEN',
    'NODD MEN Skincare & Lifestyle Creator Scouting Workspace',
    NOW(),
    NOW()
)
ON CONFLICT ("id") DO UPDATE SET
    "name" = EXCLUDED."name",
    "description" = EXCLUDED."description",
    "updatedAt" = NOW();

-- Link all active MASTER users to team_nodd_men so it appears immediately in OrgSwitcher
INSERT INTO "UserTeam" ("userId", "teamId")
SELECT u."id", 'team_nodd_men'
FROM "User" u
WHERE u."role" = 'MASTER' AND u."isActive" = true
ON CONFLICT DO NOTHING;

-- 2. DiscoveryBatch: Tracks every discovery run (Actor run ID, channel, cost, in/out yield)
CREATE TABLE IF NOT EXISTS "DiscoveryBatch" (
    "id"              TEXT PRIMARY KEY,
    "workspaceId"     TEXT NOT NULL,
    "channel"         TEXT NOT NULL, -- brand_tagged | hashtag | youtube_crosslink | manual
    "sourceList"      JSONB NOT NULL DEFAULT '[]'::jsonb,
    "actorId"         TEXT,
    "actorRunId"      TEXT,
    "costUsd"         NUMERIC(10, 4) NOT NULL DEFAULT 0,
    "recordsIn"       INTEGER NOT NULL DEFAULT 0,
    "recordsOut"      INTEGER NOT NULL DEFAULT 0,
    "incompleteCount" INTEGER NOT NULL DEFAULT 0,
    "status"          TEXT NOT NULL DEFAULT 'RUNNING', -- RUNNING | COMPLETED | FAILED | PARTIAL
    "errorMsg"        TEXT,
    "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    "completedAt"     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_discovery_batch_ws_channel
    ON "DiscoveryBatch" ("workspaceId", "channel", "createdAt" DESC);

-- 3. Provenance, Verification & Soft-Delete Columns on "Creator"
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "emailSource" TEXT;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMPTZ;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "mxStatus" TEXT;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "smtpStatus" TEXT;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "verificationProvider" TEXT;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "discoveryChannel" TEXT;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "discoveryBatchId" TEXT REFERENCES "DiscoveryBatch"("id") ON DELETE SET NULL;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "rawHandle" TEXT;
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMPTZ;

-- Roster & Yield Performance Indexes
CREATE INDEX IF NOT EXISTS idx_creator_ws_followers
    ON "Creator" ("workspaceId", "followersCount" DESC);
CREATE INDEX IF NOT EXISTS idx_creator_ws_channel_created
    ON "Creator" ("workspaceId", "discoveryChannel", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS idx_creator_ws_smtp_followers
    ON "Creator" ("workspaceId", "smtpStatus", "followersCount" DESC);

-- 4. CreatorIdentity: Canonical Identity Resolution & Deduplication Authority
CREATE TABLE IF NOT EXISTS "CreatorIdentity" (
    "id"               TEXT PRIMARY KEY,
    "workspaceId"      TEXT NOT NULL,
    "creatorId"        TEXT NOT NULL REFERENCES "Creator"("id") ON DELETE CASCADE,
    "canonicalKey"     TEXT NOT NULL, -- lowercase, no @, punctuation-normalized for fuzzy grouping
    "platform"         TEXT NOT NULL DEFAULT 'instagram',
    "platformHandle"   TEXT NOT NULL, -- exact lowercase handle without @
    "rawHandle"        TEXT,
    "platformUserId"   TEXT,
    "confidence"       NUMERIC(4, 3) NOT NULL DEFAULT 1.000,
    "discoveryChannel" TEXT,
    "discoveryBatchId" TEXT REFERENCES "DiscoveryBatch"("id") ON DELETE SET NULL,
    "createdAt"        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE ("workspaceId", "platform", "platformHandle")
);

CREATE INDEX IF NOT EXISTS idx_creator_identity_canonical
    ON "CreatorIdentity" ("workspaceId", "platform", "canonicalKey");
CREATE INDEX IF NOT EXISTS idx_creator_identity_creator
    ON "CreatorIdentity" ("creatorId");

-- 5. CreatorAdmissionEvent: Immutable Audit Log of Admissions, Rejections & Re-Verifications
CREATE TABLE IF NOT EXISTS "CreatorAdmissionEvent" (
    "id"          TEXT PRIMARY KEY,
    "workspaceId" TEXT NOT NULL,
    "creatorId"   TEXT REFERENCES "Creator"("id") ON DELETE SET NULL,
    "handle"      TEXT NOT NULL,
    "action"      TEXT NOT NULL, -- ADMITTED | REJECTED | REVERIFIED | ARCHIVED | MERGED
    "reason"      TEXT,
    "actor"       TEXT NOT NULL DEFAULT 'system',
    "metadata"    JSONB NOT NULL DEFAULT '{}'::jsonb,
    "createdAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_creator_admission_ws_created
    ON "CreatorAdmissionEvent" ("workspaceId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS idx_creator_admission_handle
    ON "CreatorAdmissionEvent" ("workspaceId", "handle");

-- 6. Grant CRUD permissions to application role (tbm_app)
GRANT SELECT, INSERT, UPDATE, DELETE ON "DiscoveryBatch" TO tbm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "CreatorIdentity" TO tbm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "CreatorAdmissionEvent" TO tbm_app;

-- 7. PostgreSQL Row-Level Security (RLS) on Creator-Facing Tables
-- Policy enforces strict tenant isolation whenever app.workspace_id is set via SET LOCAL inside a transaction.
-- Only explicit system/migration jobs setting app.workspace_id = '__SYSTEM__' can read across tenants.
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'Creator',
        'DiscoveryBatch',
        'CreatorIdentity',
        'CreatorAdmissionEvent',
        'CreatorHarvestQueue',
        'CreatorCampaign',
        'CreatorTemplate'
    ]
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_select ON %I;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_insert ON %I;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_update ON %I;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_delete ON %I;', tbl);

        EXECUTE format(
            'CREATE POLICY tenant_select ON %I FOR SELECT USING (
                current_setting(''app.workspace_id'', true) = ''__SYSTEM__''
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NOT NULL
                    AND "workspaceId" = current_setting(''app.workspace_id'', true)
                )
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NULL
                    AND "workspaceId" = ''org_troops_outreach''
                )
            );',
            tbl
        );

        EXECUTE format(
            'CREATE POLICY tenant_insert ON %I FOR INSERT WITH CHECK (
                current_setting(''app.workspace_id'', true) = ''__SYSTEM__''
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NOT NULL
                    AND "workspaceId" = current_setting(''app.workspace_id'', true)
                )
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NULL
                    AND "workspaceId" = ''org_troops_outreach''
                )
            );',
            tbl
        );

        EXECUTE format(
            'CREATE POLICY tenant_update ON %I FOR UPDATE USING (
                current_setting(''app.workspace_id'', true) = ''__SYSTEM__''
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NOT NULL
                    AND "workspaceId" = current_setting(''app.workspace_id'', true)
                )
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NULL
                    AND "workspaceId" = ''org_troops_outreach''
                )
            );',
            tbl
        );

        EXECUTE format(
            'CREATE POLICY tenant_delete ON %I FOR DELETE USING (
                current_setting(''app.workspace_id'', true) = ''__SYSTEM__''
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NOT NULL
                    AND "workspaceId" = current_setting(''app.workspace_id'', true)
                )
                OR (
                    NULLIF(current_setting(''app.workspace_id'', true), '''') IS NULL
                    AND "workspaceId" = ''org_troops_outreach''
                )
            );',
            tbl
        );
    END LOOP;
END $$;
