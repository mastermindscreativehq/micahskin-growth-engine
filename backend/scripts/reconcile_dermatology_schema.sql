-- MICAHSKIN Dermatology Intelligence: RECONCILIATION migration.
--
-- Use this INSTEAD of re-running migrate_dermatology_intelligence.sql / _primary_constraints.sql /
-- _governance.sql on a database where some of them were already (partly) applied.
-- It inspects the live catalog and creates ONLY what is missing; it never drops, renames, truncates or
-- overwrites anything, and it does not touch row-level security or grants.
--
--   * missing table                    -> created (empty)
--   * missing lead_skin_images columns -> added (nullable)
--   * missing index / foreign key / check constraint -> created
--   * object already present with the SAME definition -> left alone (logged)
--   * object present under the same name with a DIFFERENT definition, or a column with a different
--     type/nullability -> the script aborts and rolls back, changing nothing, naming the object
--   * duplicate ACTIVE assessments (which would block the one-active-per-lead index) -> the surplus ones are
--     marked 'rejected' with a 'system:migration' audit event (history is kept), only if such duplicates exist
--   * lead_skin_concerns rows violating the primary-concern rules -> normalised exactly as
--     migrate_dermatology_primary_constraints.sql does, only if a primary CHECK is missing and rows violate it
--
-- ASCII only. One transaction: either everything is reconciled or nothing is. Safe to re-run (second run
-- creates nothing). The LAST statement returns what was created / already present.

BEGIN;

SET LOCAL lock_timeout = '15s';   -- fail fast instead of queueing behind live traffic on "leads"

DROP TABLE IF EXISTS pg_temp._dermatology_recon_log;
CREATE TEMP TABLE _dermatology_recon_log (n serial, action text, object text) ON COMMIT PRESERVE ROWS;

-- 0. Preconditions ---------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.leads') IS NULL OR to_regclass('public.lead_skin_images') IS NULL THEN
    RAISE EXCEPTION 'Preconditions failed: public.leads and public.lead_skin_images must exist';
  END IF;
END $$;

-- 1. Tables (only the ones that do not exist yet) --------------------------
CREATE TABLE IF NOT EXISTS "skin_concern_categories" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "skin_concern_categories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "skin_concerns" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "description" TEXT,
    "concernType" TEXT NOT NULL,
    "clinicianEscalation" BOOLEAN NOT NULL DEFAULT false,
    "safetyGuidance" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "skin_concerns_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "lead_skin_concerns" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "concernId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "primaryKey" TEXT,
    "confidence" TEXT,
    "note" TEXT,
    "removedAt" TIMESTAMP(3),
    "removedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lead_skin_concerns_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "skin_assessments" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "consultationId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending_review',
    "version" INTEGER NOT NULL DEFAULT 1,
    "channel" TEXT NOT NULL DEFAULT 'telegram',
    "report" JSONB NOT NULL,
    "customerText" TEXT NOT NULL,
    "adminNotes" TEXT,
    "safetyFlags" TEXT[],
    "escalationRequired" BOOLEAN NOT NULL DEFAULT false,
    "productMatches" JSONB NOT NULL DEFAULT '[]',
    "missingInfo" TEXT[],
    "approvedVersion" INTEGER,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "skin_assessments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "skin_assessment_events" (
    "id" TEXT NOT NULL,
    "assessmentId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "actor" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skin_assessment_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "skin_assessment_deliveries" (
    "id" TEXT NOT NULL,
    "assessmentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "sentBy" TEXT NOT NULL,
    "message" TEXT,
    "error" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skin_assessment_deliveries_pkey" PRIMARY KEY ("id")
);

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

-- 2. Photo-analysis columns -------------------------------------------------
ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analysisStatus" TEXT;
ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analysis" JSONB;
ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analyzedAt" TIMESTAMP(3);
ALTER TABLE "lead_skin_images" ADD COLUMN IF NOT EXISTS "analysisModel" TEXT;

-- 3. The expected end state (generated from a database built by the three original scripts) ------
CREATE TEMP TABLE _exp_cols (tbl text, col text, udt text, nullable text) ON COMMIT DROP;
INSERT INTO _exp_cols VALUES
    ('admin_audit_events', 'action', 'text', 'NO'),
    ('admin_audit_events', 'actor', 'text', 'NO'),
    ('admin_audit_events', 'adminId', 'text', 'YES'),
    ('admin_audit_events', 'createdAt', 'timestamp', 'NO'),
    ('admin_audit_events', 'id', 'text', 'NO'),
    ('admin_audit_events', 'meta', 'jsonb', 'YES'),
    ('admin_audit_events', 'role', 'text', 'YES'),
    ('admin_audit_events', 'targetId', 'text', 'YES'),
    ('admin_audit_events', 'targetType', 'text', 'YES'),
    ('admin_users', 'createdAt', 'timestamp', 'NO'),
    ('admin_users', 'email', 'text', 'NO'),
    ('admin_users', 'id', 'text', 'NO'),
    ('admin_users', 'isActive', 'bool', 'NO'),
    ('admin_users', 'lastLoginAt', 'timestamp', 'YES'),
    ('admin_users', 'name', 'text', 'NO'),
    ('admin_users', 'passwordHash', 'text', 'NO'),
    ('admin_users', 'role', 'text', 'NO'),
    ('admin_users', 'updatedAt', 'timestamp', 'NO'),
    ('lead_skin_concerns', 'concernId', 'text', 'NO'),
    ('lead_skin_concerns', 'confidence', 'text', 'YES'),
    ('lead_skin_concerns', 'createdAt', 'timestamp', 'NO'),
    ('lead_skin_concerns', 'id', 'text', 'NO'),
    ('lead_skin_concerns', 'isPrimary', 'bool', 'NO'),
    ('lead_skin_concerns', 'leadId', 'text', 'NO'),
    ('lead_skin_concerns', 'note', 'text', 'YES'),
    ('lead_skin_concerns', 'primaryKey', 'text', 'YES'),
    ('lead_skin_concerns', 'removedAt', 'timestamp', 'YES'),
    ('lead_skin_concerns', 'removedBy', 'text', 'YES'),
    ('lead_skin_concerns', 'source', 'text', 'NO'),
    ('lead_skin_concerns', 'updatedAt', 'timestamp', 'NO'),
    ('lead_skin_images', 'analysis', 'jsonb', 'YES'),
    ('lead_skin_images', 'analysisModel', 'text', 'YES'),
    ('lead_skin_images', 'analysisStatus', 'text', 'YES'),
    ('lead_skin_images', 'analyzedAt', 'timestamp', 'YES'),
    ('skin_assessment_deliveries', 'assessmentId', 'text', 'NO'),
    ('skin_assessment_deliveries', 'channel', 'text', 'NO'),
    ('skin_assessment_deliveries', 'createdAt', 'timestamp', 'NO'),
    ('skin_assessment_deliveries', 'error', 'text', 'YES'),
    ('skin_assessment_deliveries', 'id', 'text', 'NO'),
    ('skin_assessment_deliveries', 'idempotencyKey', 'text', 'NO'),
    ('skin_assessment_deliveries', 'kind', 'text', 'NO'),
    ('skin_assessment_deliveries', 'message', 'text', 'YES'),
    ('skin_assessment_deliveries', 'sentAt', 'timestamp', 'YES'),
    ('skin_assessment_deliveries', 'sentBy', 'text', 'NO'),
    ('skin_assessment_deliveries', 'status', 'text', 'NO'),
    ('skin_assessment_deliveries', 'version', 'int4', 'NO'),
    ('skin_assessment_events', 'action', 'text', 'NO'),
    ('skin_assessment_events', 'actor', 'text', 'NO'),
    ('skin_assessment_events', 'assessmentId', 'text', 'NO'),
    ('skin_assessment_events', 'createdAt', 'timestamp', 'NO'),
    ('skin_assessment_events', 'fromStatus', 'text', 'YES'),
    ('skin_assessment_events', 'id', 'text', 'NO'),
    ('skin_assessment_events', 'meta', 'jsonb', 'YES'),
    ('skin_assessment_events', 'toStatus', 'text', 'YES'),
    ('skin_assessment_events', 'version', 'int4', 'NO'),
    ('skin_assessments', 'adminNotes', 'text', 'YES'),
    ('skin_assessments', 'approvedAt', 'timestamp', 'YES'),
    ('skin_assessments', 'approvedBy', 'text', 'YES'),
    ('skin_assessments', 'approvedVersion', 'int4', 'YES'),
    ('skin_assessments', 'channel', 'text', 'NO'),
    ('skin_assessments', 'consultationId', 'text', 'YES'),
    ('skin_assessments', 'createdAt', 'timestamp', 'NO'),
    ('skin_assessments', 'customerText', 'text', 'NO'),
    ('skin_assessments', 'escalationRequired', 'bool', 'NO'),
    ('skin_assessments', 'id', 'text', 'NO'),
    ('skin_assessments', 'leadId', 'text', 'NO'),
    ('skin_assessments', 'missingInfo', '_text', 'YES'),
    ('skin_assessments', 'productMatches', 'jsonb', 'NO'),
    ('skin_assessments', 'report', 'jsonb', 'NO'),
    ('skin_assessments', 'safetyFlags', '_text', 'YES'),
    ('skin_assessments', 'sentAt', 'timestamp', 'YES'),
    ('skin_assessments', 'status', 'text', 'NO'),
    ('skin_assessments', 'updatedAt', 'timestamp', 'NO'),
    ('skin_assessments', 'version', 'int4', 'NO'),
    ('skin_concern_categories', 'id', 'text', 'NO'),
    ('skin_concern_categories', 'name', 'text', 'NO'),
    ('skin_concern_categories', 'slug', 'text', 'NO'),
    ('skin_concern_categories', 'sortOrder', 'int4', 'NO'),
    ('skin_concerns', 'categoryId', 'text', 'NO'),
    ('skin_concerns', 'clinicianEscalation', 'bool', 'NO'),
    ('skin_concerns', 'concernType', 'text', 'NO'),
    ('skin_concerns', 'createdAt', 'timestamp', 'NO'),
    ('skin_concerns', 'description', 'text', 'YES'),
    ('skin_concerns', 'id', 'text', 'NO'),
    ('skin_concerns', 'isActive', 'bool', 'NO'),
    ('skin_concerns', 'name', 'text', 'NO'),
    ('skin_concerns', 'safetyGuidance', 'text', 'YES'),
    ('skin_concerns', 'slug', 'text', 'NO'),
    ('skin_concerns', 'sortOrder', 'int4', 'NO'),
    ('skin_concerns', 'updatedAt', 'timestamp', 'NO');

CREATE TEMP TABLE _exp_idx (tbl text, name text, def text, phase int) ON COMMIT DROP;
INSERT INTO _exp_idx VALUES
    ($q$admin_audit_events$q$, $q$admin_audit_events_adminId_createdAt_idx$q$, $q$CREATE INDEX "admin_audit_events_adminId_createdAt_idx" ON public.admin_audit_events USING btree ("adminId", "createdAt")$q$, 1),
    ($q$admin_audit_events$q$, $q$admin_audit_events_createdAt_idx$q$, $q$CREATE INDEX "admin_audit_events_createdAt_idx" ON public.admin_audit_events USING btree ("createdAt")$q$, 1),
    ($q$admin_users$q$, $q$admin_users_email_key$q$, $q$CREATE UNIQUE INDEX admin_users_email_key ON public.admin_users USING btree (email)$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_concernId_removedAt_idx$q$, $q$CREATE INDEX "lead_skin_concerns_concernId_removedAt_idx" ON public.lead_skin_concerns USING btree ("concernId", "removedAt")$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_createdAt_idx$q$, $q$CREATE INDEX "lead_skin_concerns_createdAt_idx" ON public.lead_skin_concerns USING btree ("createdAt")$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_leadId_concernId_source_key$q$, $q$CREATE UNIQUE INDEX "lead_skin_concerns_leadId_concernId_source_key" ON public.lead_skin_concerns USING btree ("leadId", "concernId", source)$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_leadId_removedAt_idx$q$, $q$CREATE INDEX "lead_skin_concerns_leadId_removedAt_idx" ON public.lead_skin_concerns USING btree ("leadId", "removedAt")$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_primaryKey_key$q$, $q$CREATE UNIQUE INDEX "lead_skin_concerns_primaryKey_key" ON public.lead_skin_concerns USING btree ("primaryKey")$q$, 1),
    ($q$skin_assessment_deliveries$q$, $q$skin_assessment_deliveries_assessmentId_idx$q$, $q$CREATE INDEX "skin_assessment_deliveries_assessmentId_idx" ON public.skin_assessment_deliveries USING btree ("assessmentId")$q$, 1),
    ($q$skin_assessment_deliveries$q$, $q$skin_assessment_deliveries_idempotencyKey_key$q$, $q$CREATE UNIQUE INDEX "skin_assessment_deliveries_idempotencyKey_key" ON public.skin_assessment_deliveries USING btree ("idempotencyKey")$q$, 1),
    ($q$skin_assessment_events$q$, $q$skin_assessment_events_assessmentId_createdAt_idx$q$, $q$CREATE INDEX "skin_assessment_events_assessmentId_createdAt_idx" ON public.skin_assessment_events USING btree ("assessmentId", "createdAt")$q$, 1),
    ($q$skin_assessments$q$, $q$skin_assessments_consultationId_key$q$, $q$CREATE UNIQUE INDEX "skin_assessments_consultationId_key" ON public.skin_assessments USING btree ("consultationId")$q$, 1),
    ($q$skin_assessments$q$, $q$skin_assessments_leadId_idx$q$, $q$CREATE INDEX "skin_assessments_leadId_idx" ON public.skin_assessments USING btree ("leadId")$q$, 1),
    ($q$skin_assessments$q$, $q$skin_assessments_one_active_per_lead$q$, $q$CREATE UNIQUE INDEX skin_assessments_one_active_per_lead ON public.skin_assessments USING btree ("leadId") WHERE (status = ANY (ARRAY['draft'::text, 'pending_review'::text, 'needs_information'::text, 'escalated'::text, 'approved'::text]))$q$, 3),
    ($q$skin_assessments$q$, $q$skin_assessments_status_createdAt_idx$q$, $q$CREATE INDEX "skin_assessments_status_createdAt_idx" ON public.skin_assessments USING btree (status, "createdAt")$q$, 1),
    ($q$skin_concern_categories$q$, $q$skin_concern_categories_slug_key$q$, $q$CREATE UNIQUE INDEX skin_concern_categories_slug_key ON public.skin_concern_categories USING btree (slug)$q$, 1),
    ($q$skin_concerns$q$, $q$skin_concerns_categoryId_idx$q$, $q$CREATE INDEX "skin_concerns_categoryId_idx" ON public.skin_concerns USING btree ("categoryId")$q$, 1),
    ($q$skin_concerns$q$, $q$skin_concerns_slug_key$q$, $q$CREATE UNIQUE INDEX skin_concerns_slug_key ON public.skin_concerns USING btree (slug)$q$, 1);

CREATE TEMP TABLE _exp_con (tbl text, name text, def text, phase int) ON COMMIT DROP;
INSERT INTO _exp_con VALUES
    ($q$admin_users$q$, $q$admin_users_role_check$q$, $q$CHECK ((role = ANY (ARRAY['super_admin'::text, 'skincare_admin'::text, 'clinical_reviewer'::text])))$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_concernId_fkey$q$, $q$FOREIGN KEY ("concernId") REFERENCES skin_concerns(id) ON UPDATE CASCADE ON DELETE RESTRICT$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_leadId_fkey$q$, $q$FOREIGN KEY ("leadId") REFERENCES leads(id) ON UPDATE CASCADE ON DELETE RESTRICT$q$, 1),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_primary_active$q$, $q$CHECK (((NOT "isPrimary") OR ("removedAt" IS NULL)))$q$, 2),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_primary_is_lead$q$, $q$CHECK ((("primaryKey" IS NULL) OR ("primaryKey" = "leadId")))$q$, 2),
    ($q$lead_skin_concerns$q$, $q$lead_skin_concerns_primary_sync$q$, $q$CHECK (("isPrimary" = ("primaryKey" IS NOT NULL)))$q$, 2),
    ($q$skin_assessment_deliveries$q$, $q$skin_assessment_deliveries_assessmentId_fkey$q$, $q$FOREIGN KEY ("assessmentId") REFERENCES skin_assessments(id) ON UPDATE CASCADE ON DELETE RESTRICT$q$, 1),
    ($q$skin_assessment_events$q$, $q$skin_assessment_events_assessmentId_fkey$q$, $q$FOREIGN KEY ("assessmentId") REFERENCES skin_assessments(id) ON UPDATE CASCADE ON DELETE RESTRICT$q$, 1),
    ($q$skin_assessments$q$, $q$skin_assessments_leadId_fkey$q$, $q$FOREIGN KEY ("leadId") REFERENCES leads(id) ON UPDATE CASCADE ON DELETE RESTRICT$q$, 1),
    ($q$skin_concerns$q$, $q$skin_concerns_categoryId_fkey$q$, $q$FOREIGN KEY ("categoryId") REFERENCES skin_concern_categories(id) ON UPDATE CASCADE ON DELETE RESTRICT$q$, 1);

-- 4. Every expected column must exist with the expected type and nullability (existing tables are never altered) ---
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(e.tbl || '.' || e.col || CASE WHEN c.column_name IS NULL THEN ' (missing)'
                                                   ELSE ' (found ' || c.udt_name || '/' || c.is_nullable || ', expected ' || e.udt || '/' || e.nullable || ')' END, '; ')
    INTO bad
    FROM _exp_cols e
    LEFT JOIN information_schema.columns c
           ON c.table_schema = 'public' AND c.table_name = e.tbl AND c.column_name = e.col
   WHERE c.column_name IS NULL OR c.udt_name <> e.udt OR c.is_nullable <> e.nullable;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Column drift, nothing was changed: %', bad;
  END IF;
END $$;

-- 5. Helpers: create-if-missing with definition checks ------------------------
CREATE OR REPLACE FUNCTION pg_temp.recon_index(p_phase int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r record; live text; same text;
BEGIN
  FOR r IN SELECT * FROM _exp_idx WHERE phase = p_phase ORDER BY name LOOP
    SELECT replace(regexp_replace(pg_get_indexdef(i.indexrelid), '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON '), 'public.', '')
      INTO live
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = r.name;
    IF FOUND THEN
      IF live IS DISTINCT FROM replace(regexp_replace(r.def, '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON '), 'public.', '') THEN
        RAISE EXCEPTION 'Index % exists with a different definition (%), nothing was changed', r.name, live;
      END IF;
      INSERT INTO _dermatology_recon_log (action, object) VALUES ('already present', 'index ' || r.name);
      CONTINUE;
    END IF;
    SELECT x.indexname INTO same FROM pg_indexes x
     WHERE x.schemaname = 'public' AND x.tablename = r.tbl
       AND replace(regexp_replace(x.indexdef, '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON '), 'public.', '')
         = replace(regexp_replace(r.def, '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON '), 'public.', '')
     LIMIT 1;
    IF same IS NOT NULL THEN
      INSERT INTO _dermatology_recon_log (action, object) VALUES ('equivalent present as ' || same, 'index ' || r.name);
      CONTINUE;
    END IF;
    EXECUTE r.def;
    INSERT INTO _dermatology_recon_log (action, object) VALUES ('CREATED', 'index ' || r.name);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.recon_con(p_phase int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r record; live text; same text;
BEGIN
  FOR r IN SELECT * FROM _exp_con WHERE phase = p_phase ORDER BY name LOOP
    SELECT replace(pg_get_constraintdef(c.oid), 'public.', '') INTO live
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = r.tbl AND c.conname = r.name;
    IF FOUND THEN
      IF live IS DISTINCT FROM replace(r.def, 'public.', '') THEN
        RAISE EXCEPTION 'Constraint % on % exists with a different definition (%), nothing was changed', r.name, r.tbl, live;
      END IF;
      INSERT INTO _dermatology_recon_log (action, object) VALUES ('already present', 'constraint ' || r.name);
      CONTINUE;
    END IF;
    SELECT c.conname INTO same
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = r.tbl AND replace(pg_get_constraintdef(c.oid), 'public.', '') = replace(r.def, 'public.', '')
     LIMIT 1;
    IF same IS NOT NULL THEN
      INSERT INTO _dermatology_recon_log (action, object) VALUES ('equivalent present as ' || same, 'constraint ' || r.name);
      CONTINUE;
    END IF;
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s', r.tbl, r.name, r.def);
    INSERT INTO _dermatology_recon_log (action, object) VALUES ('CREATED', 'constraint ' || r.name);
  END LOOP;
END $$;

-- 6. Indexes and foreign keys / role check (no data dependency) ---------------
SELECT pg_temp.recon_index(1);
SELECT pg_temp.recon_con(1);

-- 7. Primary-concern CHECKs: normalise violating rows first, only if a CHECK is still missing -----------
DO $$
DECLARE missing int; fixed int := 0; n int;
BEGIN
  SELECT count(*) INTO missing FROM _exp_con e
   WHERE e.phase = 2 AND NOT EXISTS (
     SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
      WHERE t.relname = e.tbl AND c.conname = e.name AND t.relnamespace = 'public'::regnamespace);
  IF missing > 0 THEN
    UPDATE "lead_skin_concerns" SET "isPrimary" = false, "primaryKey" = NULL
     WHERE "removedAt" IS NOT NULL AND ("isPrimary" OR "primaryKey" IS NOT NULL);
    GET DIAGNOSTICS n = ROW_COUNT; fixed := fixed + n;
    UPDATE "lead_skin_concerns" SET "isPrimary" = false, "primaryKey" = NULL
     WHERE "isPrimary" AND "id" NOT IN (
       SELECT DISTINCT ON ("leadId") "id" FROM "lead_skin_concerns"
        WHERE "isPrimary" AND "removedAt" IS NULL ORDER BY "leadId", "createdAt", "id");
    GET DIAGNOSTICS n = ROW_COUNT; fixed := fixed + n;
    UPDATE "lead_skin_concerns" SET "primaryKey" = NULL WHERE NOT "isPrimary" AND "primaryKey" IS NOT NULL;
    GET DIAGNOSTICS n = ROW_COUNT; fixed := fixed + n;
    UPDATE "lead_skin_concerns" SET "primaryKey" = "leadId" WHERE "isPrimary" AND "primaryKey" IS DISTINCT FROM "leadId";
    GET DIAGNOSTICS n = ROW_COUNT; fixed := fixed + n;
    INSERT INTO _dermatology_recon_log (action, object) VALUES ('rows normalised: ' || fixed, 'lead_skin_concerns primary flags');
  END IF;
END $$;
SELECT pg_temp.recon_con(2);

-- 8. One active assessment per lead: reconcile duplicates (audited), then the partial unique index ---------
DO $$
DECLARE n int;
BEGIN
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
  ), ev AS (
    INSERT INTO "skin_assessment_events" ("id", "assessmentId", "action", "fromStatus", "toStatus", "actor", "version", "meta")
    SELECT 'mig_' || replace(gen_random_uuid()::text, '-', ''), "id", 'rejected', old_status, 'rejected', 'system:migration', "version",
           jsonb_build_object('reason', 'duplicate active assessment superseded by one-active-assessment-per-lead reconciliation')
    FROM losers
    RETURNING 1
  )
  SELECT count(*) INTO n FROM ev;
  IF n > 0 THEN
    INSERT INTO _dermatology_recon_log (action, object) VALUES ('duplicates rejected: ' || n, 'skin_assessments (history kept, audited)');
  END IF;
END $$;
SELECT pg_temp.recon_index(3);

-- 9. Final verification: everything expected is present with the expected definition ---------------------
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(e.name, ', ') INTO bad FROM _exp_idx e
   WHERE NOT EXISTS (SELECT 1 FROM pg_indexes x WHERE x.schemaname = 'public' AND x.tablename = e.tbl
     AND replace(regexp_replace(x.indexdef, '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON '), 'public.', '')
       = replace(regexp_replace(e.def, '^CREATE (UNIQUE )?INDEX \S+ ON ', 'CREATE \1INDEX ON '), 'public.', ''));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Verification failed, nothing was changed. Missing indexes: %', bad; END IF;
  SELECT string_agg(e.name, ', ') INTO bad FROM _exp_con e
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relnamespace = 'public'::regnamespace AND t.relname = e.tbl
       AND replace(pg_get_constraintdef(c.oid), 'public.', '') = replace(e.def, 'public.', ''));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Verification failed, nothing was changed. Missing constraints: %', bad; END IF;
END $$;

DROP FUNCTION pg_temp.recon_index(int);
DROP FUNCTION pg_temp.recon_con(int);

COMMIT;

-- What this run did. 'CREATED' rows are new; everything else already existed.
SELECT action, object FROM _dermatology_recon_log ORDER BY n;
