-- Skin Intelligence Census: provenance columns on lead_skin_concerns.
-- ADDITIVE and idempotent: nullable columns + one index. No existing row is modified or deleted.
-- Apply BEFORE deploying the code that reads these columns (Prisma selects every column).
ALTER TABLE "lead_skin_concerns" ADD COLUMN IF NOT EXISTS "origin"       TEXT;
ALTER TABLE "lead_skin_concerns" ADD COLUMN IF NOT EXISTS "originField"  TEXT;
ALTER TABLE "lead_skin_concerns" ADD COLUMN IF NOT EXISTS "recordedAt"   TIMESTAMP(3);
ALTER TABLE "lead_skin_concerns" ADD COLUMN IF NOT EXISTS "reconciledAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "lead_skin_concerns_recordedAt_idx" ON "lead_skin_concerns" ("recordedAt");
-- Census list/filter performance (population = all leads).
CREATE INDEX IF NOT EXISTS "leads_createdAt_idx" ON "leads" ("createdAt");
CREATE INDEX IF NOT EXISTS "leads_sourcePlatform_idx" ON "leads" ("sourcePlatform");
