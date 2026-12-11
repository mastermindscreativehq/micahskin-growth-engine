-- MICAHSKIN Dermatology Intelligence: base schema (tables, indexes, foreign keys). Run ONCE; NOT idempotent.
-- Order: 1) this file, 2) migrate_dermatology_primary_constraints.sql, 3) migrate_dermatology_governance.sql.
-- Wrapped in one transaction: if any statement fails nothing is applied.

BEGIN;

-- CreateTable
CREATE TABLE "skin_concern_categories" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "skin_concern_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skin_concerns" (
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

-- CreateTable
CREATE TABLE "lead_skin_concerns" (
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

-- CreateTable
CREATE TABLE "skin_assessments" (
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

-- CreateTable
CREATE TABLE "skin_assessment_events" (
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

-- CreateTable
CREATE TABLE "skin_assessment_deliveries" (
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

-- CreateIndex
CREATE UNIQUE INDEX "skin_concern_categories_slug_key" ON "skin_concern_categories"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "skin_concerns_slug_key" ON "skin_concerns"("slug");

-- CreateIndex
CREATE INDEX "skin_concerns_categoryId_idx" ON "skin_concerns"("categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "lead_skin_concerns_primaryKey_key" ON "lead_skin_concerns"("primaryKey");

-- CreateIndex
CREATE INDEX "lead_skin_concerns_concernId_removedAt_idx" ON "lead_skin_concerns"("concernId", "removedAt");

-- CreateIndex
CREATE INDEX "lead_skin_concerns_leadId_removedAt_idx" ON "lead_skin_concerns"("leadId", "removedAt");

-- CreateIndex
CREATE INDEX "lead_skin_concerns_createdAt_idx" ON "lead_skin_concerns"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "lead_skin_concerns_leadId_concernId_source_key" ON "lead_skin_concerns"("leadId", "concernId", "source");

-- CreateIndex
CREATE UNIQUE INDEX "skin_assessments_consultationId_key" ON "skin_assessments"("consultationId");

-- CreateIndex
CREATE INDEX "skin_assessments_leadId_idx" ON "skin_assessments"("leadId");

-- CreateIndex
CREATE INDEX "skin_assessments_status_createdAt_idx" ON "skin_assessments"("status", "createdAt");

-- CreateIndex
CREATE INDEX "skin_assessment_events_assessmentId_createdAt_idx" ON "skin_assessment_events"("assessmentId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "skin_assessment_deliveries_idempotencyKey_key" ON "skin_assessment_deliveries"("idempotencyKey");

-- CreateIndex
CREATE INDEX "skin_assessment_deliveries_assessmentId_idx" ON "skin_assessment_deliveries"("assessmentId");

-- AddForeignKey
ALTER TABLE "skin_concerns" ADD CONSTRAINT "skin_concerns_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "skin_concern_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_skin_concerns" ADD CONSTRAINT "lead_skin_concerns_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lead_skin_concerns" ADD CONSTRAINT "lead_skin_concerns_concernId_fkey" FOREIGN KEY ("concernId") REFERENCES "skin_concerns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skin_assessments" ADD CONSTRAINT "skin_assessments_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "leads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skin_assessment_events" ADD CONSTRAINT "skin_assessment_events_assessmentId_fkey" FOREIGN KEY ("assessmentId") REFERENCES "skin_assessments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skin_assessment_deliveries" ADD CONSTRAINT "skin_assessment_deliveries_assessmentId_fkey" FOREIGN KEY ("assessmentId") REFERENCES "skin_assessments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
