-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "run_status" AS ENUM ('planning', 'waiting_for_approval', 'running', 'completed', 'cancelled', 'failed');

-- CreateEnum
CREATE TYPE "approval_status" AS ENUM ('pending', 'approved', 'rejected', 'expired', 'cancelled');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "runs" (
    "id" TEXT NOT NULL,
    "sequence" BIGSERIAL NOT NULL,
    "owner_id" TEXT NOT NULL,
    "bugs" JSON NOT NULL,
    "status" "run_status" NOT NULL DEFAULT 'planning',
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "finished_at" TIMESTAMPTZ(3),
    "error_code" TEXT,
    "outcome" TEXT,
    "last_event_number" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_events" (
    "run_id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "event" JSON NOT NULL,

    CONSTRAINT "run_events_pkey" PRIMARY KEY ("run_id","number")
);

-- CreateTable
CREATE TABLE "approvals" (
    "run_id" TEXT NOT NULL,
    "status" "approval_status" NOT NULL,
    "record" JSON NOT NULL,

    CONSTRAINT "approvals_pkey" PRIMARY KEY ("run_id")
);

-- CreateTable
CREATE TABLE "run_reports" (
    "run_id" TEXT NOT NULL,
    "report" JSON NOT NULL,

    CONSTRAINT "run_reports_pkey" PRIMARY KEY ("run_id")
);

-- CreateTable
CREATE TABLE "run_evidence" (
    "run_id" TEXT NOT NULL,
    "evidence" JSON NOT NULL,

    CONSTRAINT "run_evidence_pkey" PRIMARY KEY ("run_id")
);

-- CreateTable
CREATE TABLE "run_starts" (
    "id" BIGSERIAL NOT NULL,
    "owner_id" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "run_starts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gemini_requests" (
    "id" BIGSERIAL NOT NULL,
    "caller" TEXT NOT NULL,
    "reserved_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gemini_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "runs_sequence_key" ON "runs"("sequence");

-- CreateIndex
CREATE INDEX "runs_owner_id_sequence_idx" ON "runs"("owner_id", "sequence" DESC);

-- CreateIndex
CREATE INDEX "runs_finished_at_idx" ON "runs"("finished_at");

-- CreateIndex
CREATE INDEX "run_starts_started_at_idx" ON "run_starts"("started_at");

-- CreateIndex
CREATE INDEX "gemini_requests_reserved_at_idx" ON "gemini_requests"("reserved_at");

-- CreateIndex
CREATE INDEX "gemini_requests_caller_idx" ON "gemini_requests"("caller");

-- AddForeignKey
ALTER TABLE "runs" ADD CONSTRAINT "runs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_reports" ADD CONSTRAINT "run_reports_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_evidence" ADD CONSTRAINT "run_evidence_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_starts" ADD CONSTRAINT "run_starts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
