-- MICAHSKIN Dermatology Intelligence - governance migration (ADDITIVE; safe to re-run).
--
-- NOT applied anywhere by the codebase. Review, then run once in the Supabase SQL editor (or psql on the
-- direct 5432 connection) AFTER migrate_dermatology_intelligence.sql and migrate_dermatology_primary_constraints.sql.
--
-- Contents
--   1. admin_users + admin_audit_events          (individual admin identities and audit trail)
--   2. lead_skin_images vision-analysis columns  (nullable; existing rows untouched)
--   3. ONE ACTIVE ASSESSMENT PER LEAD            (duplicate report, safe repair, partial unique index)
--
-- Nothing here drops or rewrites existing data except step 3b, which only marks surplus duplicate ACTIVE
-- assessments as 'rejected' (kept as history, with an audit event) and only if duplicates exist.
-- Run step 3a first on its own if you want to inspect the duplicates before 3b changes anything
-- (the SQL editor only shows the LAST statement's result, so the report in 3a is only visible when run alone).
-- The whole script runs in one transaction: if anything fails nothing is applied.

BEGIN;

-- 1. Admin identities ------------------------------------------------------

CREATE TABLE IF NOT EXISTS "admin_users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_users_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "admin_users_email_key" ON "admin_users"("email");

DO $$ BEGIN
  ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_role_check"
    CHECK ("role" IN ('super_admin', 'skincare_admin', 'clinical_reviewer'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "admin_audit_events" (
    "id" TEXT NOT NULL,
    "adminId" TEXT,
    "actor" TEXT NOT NULL,
    "role" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "admin_audit_events_createdAt_idx" ON "admin_audit_events"("createdAt");
CREATE INDEX IF NOT EXISTS "admin_audit_events_adminId_createdAt_idx" ON "admin_audit_events"("adminId", "createdAt");

-- 2. Vision analysis columns -----------------------------------------------

ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analysisStatus" TEXT;
ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analysis" JSONB;
ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analyzedAt" TIMESTAMP(3);
ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analysisModel" TEXT;

-- 3. One active assessment per lead ----------------------------------------
-- "Active" = draft | pending_review | needs_information | escalated | approved.
-- rejected and sent assessments are history and may coexist with one active assessment.

-- 3a. Inspect duplicates (read-only). Expect zero rows on a database that only ran the application code.
SELECT "leadId", count(*) AS active_assessments, array_agg("id" ORDER BY "createdAt") AS assessment_ids
FROM "skin_assessments"
WHERE "status" IN ('draft', 'pending_review', 'needs_information', 'escalated', 'approved')
GROUP BY "leadId"
HAVING count(*) > 1;

-- 3b. Repair: per lead keep the most advanced active assessment (approved > escalated > needs_information >
-- pending_review > draft; newest wins ties) and mark the others 'rejected' with an audit event.
-- Idempotent: does nothing when there are no duplicates.
WITH ranked AS (
  SELECT "id", "status", "version",
         row_number() OVER (
           PARTITION BY "leadId"
           ORDER BY CASE "status" WHEN 'approved' THEN 5 WHEN 'escalated' THEN 4 WHEN 'needs_information' THEN 3
                                  WHEN 'pending_review' THEN 2 ELSE 1 END DESC,
                    "createdAt" DESC
         ) AS rn
  FROM "skin_assessments"
  WHERE "status" IN ('draft', 'pending_review', 'needs_information', 'escalated', 'approved')
), losers AS (
  UPDATE "skin_assessments" a
     SET "status" = 'rejected', "updatedAt" = CURRENT_TIMESTAMP
    FROM ranked r
   WHERE a."id" = r."id" AND r.rn > 1
  RETURNING a."id", r."status" AS old_status, a."version"
)
INSERT INTO "skin_assessment_events" ("id", "assessmentId", "action", "fromStatus", "toStatus", "actor", "version", "meta")
SELECT 'mig_' || replace(gen_random_uuid()::text, '-', ''), "id", 'rejected', old_status, 'rejected',
       'system:migration', "version",
       jsonb_build_object('reason', 'duplicate active assessment superseded by one-active-assessment-per-lead migration')
FROM losers;

-- 3c. The guarantee. A second active assessment for the same lead is now rejected by the database.
CREATE UNIQUE INDEX IF NOT EXISTS "skin_assessments_one_active_per_lead"
  ON "skin_assessments" ("leadId")
  WHERE "status" IN ('draft', 'pending_review', 'needs_information', 'escalated', 'approved');

COMMIT;
