-- Dermatology Intelligence: database-level guarantees for the primary concern.
-- NOT applied to any shared/production database yet. Run AFTER migrate_dermatology_intelligence.sql.
-- Idempotent: safe to re-run. Prisma does not manage CHECK constraints, so `prisma db push`
-- neither creates nor drops them; this file is the only place they are defined.

BEGIN;

-- 1. Repair legacy/inconsistent rows so the constraints can be added.
UPDATE "lead_skin_concerns" SET "isPrimary" = false, "primaryKey" = NULL
 WHERE "removedAt" IS NOT NULL AND ("isPrimary" OR "primaryKey" IS NOT NULL);

UPDATE "lead_skin_concerns" SET "isPrimary" = false, "primaryKey" = NULL
 WHERE "isPrimary" AND "id" NOT IN (
   SELECT DISTINCT ON ("leadId") "id" FROM "lead_skin_concerns"
    WHERE "isPrimary" AND "removedAt" IS NULL ORDER BY "leadId", "createdAt", "id");

UPDATE "lead_skin_concerns" SET "primaryKey" = NULL WHERE NOT "isPrimary" AND "primaryKey" IS NOT NULL;

UPDATE "lead_skin_concerns" SET "primaryKey" = "leadId" WHERE "isPrimary" AND "primaryKey" IS DISTINCT FROM "leadId";

-- 2. isPrimary and primaryKey must always agree.
ALTER TABLE "lead_skin_concerns" DROP CONSTRAINT IF EXISTS "lead_skin_concerns_primary_sync";
ALTER TABLE "lead_skin_concerns" ADD CONSTRAINT "lead_skin_concerns_primary_sync"
  CHECK ("isPrimary" = ("primaryKey" IS NOT NULL));

-- 3. A removed (soft-deleted) row can never be primary.
ALTER TABLE "lead_skin_concerns" DROP CONSTRAINT IF EXISTS "lead_skin_concerns_primary_active";
ALTER TABLE "lead_skin_concerns" ADD CONSTRAINT "lead_skin_concerns_primary_active"
  CHECK (NOT "isPrimary" OR "removedAt" IS NULL);

-- 4. primaryKey must be the row's own lead (so UNIQUE(primaryKey) means one primary per lead).
ALTER TABLE "lead_skin_concerns" DROP CONSTRAINT IF EXISTS "lead_skin_concerns_primary_is_lead";
ALTER TABLE "lead_skin_concerns" ADD CONSTRAINT "lead_skin_concerns_primary_is_lead"
  CHECK ("primaryKey" IS NULL OR "primaryKey" = "leadId");

COMMIT;
