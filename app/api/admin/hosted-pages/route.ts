import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { isSafeHostedFilePath } from "@/lib/tracking/hosted-pages";
import { expireLinks } from "@/lib/tracking/link-cache";

export const runtime = "nodejs";

// Guide pages served from OpenReply's own domain (see HostedPage). A tracked
// link whose destination equals a page's sourceUrl serves that page instead of
// redirecting, so pointing a campaign at a claude.ai artifact keeps working:
// upload the artifact's files here once and every DM button for it opens the
// copy.
//
// GET                      list pages and every live campaign destination
// POST {sourceUrl, html, title?, files?: [{path, contentType, base64}]}
//                          create or replace a page and all its files
// DELETE ?sourceUrl=...    remove a page; its links go back to redirecting

const MAX_FILE_BYTES = 2 * 1024 * 1024;

type UploadFile = { path?: unknown; contentType?: unknown; base64?: unknown };

export async function GET() {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) return unauthorized();

  const pages = await prisma.hostedPage.findMany({
    where: { workspaceId },
    orderBy: { updatedAt: "desc" },
    select: {
      id: true,
      sourceUrl: true,
      title: true,
      updatedAt: true,
      files: { select: { path: true } },
    },
  });
  const links = await prisma.trackedLink.findMany({
    where: { workspaceId, destinationUrl: { in: pages.map((page) => page.sourceUrl) } },
    select: { destinationUrl: true, slug: true },
  });

  // Every place a live campaign's DM button points, and whether a copy is
  // hosted for it yet.
  const destinations = await prisma.trackedLink.findMany({
    where: { workspaceId, automation: { isActive: true } },
    distinct: ["destinationUrl"],
    select: { destinationUrl: true, automation: { select: { name: true } } },
  });
  const hostedUrls = new Set(pages.map((page) => page.sourceUrl));

  return NextResponse.json({
    success: true,
    data: {
      destinations: destinations.map((link) => ({
        url: link.destinationUrl,
        campaign: link.automation.name,
        hosted: hostedUrls.has(link.destinationUrl),
      })),
      pages: pages.map((page) => ({
        ...page,
        files: page.files.map((file) => file.path),
        linkSlugs: links
          .filter((link) => link.destinationUrl === page.sourceUrl)
          .map((link) => link.slug),
      })),
    },
  });
}

export async function POST(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) return unauthorized();

  let body: { sourceUrl?: unknown; html?: unknown; title?: unknown; files?: unknown };
  try {
    body = await request.json();
  } catch {
    return badRequest("Body must be JSON");
  }

  const sourceUrl = typeof body.sourceUrl === "string" ? body.sourceUrl.trim() : "";
  if (!/^https?:\/\//.test(sourceUrl)) return badRequest("sourceUrl must be an http(s) URL");
  if (typeof body.html !== "string" || !body.html.trim()) return badRequest("html is required");
  const title = typeof body.title === "string" ? body.title.slice(0, 200) : null;

  const rawFiles = Array.isArray(body.files) ? (body.files as UploadFile[]) : [];
  const files: { path: string; contentType: string; data: Uint8Array<ArrayBuffer> }[] = [];
  for (const file of rawFiles) {
    if (typeof file.path !== "string" || !isSafeHostedFilePath(file.path)) {
      return badRequest(`Bad file path: ${String(file.path)}`);
    }
    if (typeof file.base64 !== "string") return badRequest(`${file.path}: base64 is required`);
    const data = new Uint8Array(Buffer.from(file.base64, "base64"));
    if (data.byteLength > MAX_FILE_BYTES) return badRequest(`${file.path} is over 2 MB`);
    files.push({
      path: file.path,
      contentType: typeof file.contentType === "string" ? file.contentType : "application/octet-stream",
      data,
    });
  }

  const page = await prisma.$transaction(async (tx) => {
    const saved = await tx.hostedPage.upsert({
      where: { workspaceId_sourceUrl: { workspaceId, sourceUrl } },
      create: { workspaceId, sourceUrl, title, html: body.html as string },
      update: { title, html: body.html as string },
      select: { id: true, updatedAt: true },
    });
    await tx.hostedFile.deleteMany({ where: { pageId: saved.id } });
    if (files.length) {
      await tx.hostedFile.createMany({
        data: files.map((file) => ({ ...file, pageId: saved.id })),
      });
    }
    return saved;
  });

  const links = await prisma.trackedLink.findMany({
    where: { workspaceId, destinationUrl: sourceUrl },
    select: { slug: true },
  });
  await expireLinks(links.map((link) => link.slug));

  return NextResponse.json({
    success: true,
    data: { id: page.id, updatedAt: page.updatedAt, files: files.length, linkSlugs: links.map((l) => l.slug) },
  });
}

export async function DELETE(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) return unauthorized();
  const sourceUrl = request.nextUrl.searchParams.get("sourceUrl");
  if (!sourceUrl) return badRequest("sourceUrl is required");

  const { count } = await prisma.hostedPage.deleteMany({ where: { workspaceId, sourceUrl } });
  const links = await prisma.trackedLink.findMany({
    where: { workspaceId, destinationUrl: sourceUrl },
    select: { slug: true },
  });
  await expireLinks(links.map((link) => link.slug));
  return NextResponse.json({ success: true, data: { deleted: count } });
}

function unauthorized() {
  return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
}

function badRequest(error: string) {
  return NextResponse.json({ success: false, error }, { status: 400 });
}
