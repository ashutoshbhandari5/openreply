-- Guide pages served from OpenReply's own domain instead of redirecting to
-- claude.ai, whose artifact pages often load blank in Instagram's in-app browser.

-- CreateTable
CREATE TABLE IF NOT EXISTS "HostedPage" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "title" TEXT,
    "html" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HostedPage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "HostedFile" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "data" BYTEA NOT NULL,

    CONSTRAINT "HostedFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "HostedPage_workspaceId_sourceUrl_key" ON "HostedPage"("workspaceId", "sourceUrl");
CREATE INDEX IF NOT EXISTS "HostedPage_sourceUrl_idx" ON "HostedPage"("sourceUrl");
CREATE UNIQUE INDEX IF NOT EXISTS "HostedFile_pageId_path_key" ON "HostedFile"("pageId", "path");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "HostedPage" ADD CONSTRAINT "HostedPage_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "HostedFile" ADD CONSTRAINT "HostedFile_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "HostedPage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
