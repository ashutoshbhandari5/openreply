import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { isSafeHostedFilePath } from "@/lib/tracking/hosted-pages";

export const runtime = "nodejs";

type HostedFileRouteProps = {
  params: Promise<{ id: string; version: string; path: string[] }>;
};

// Images and other files of a hosted guide page. The version segment changes
// whenever the page is uploaded again, so a response can be cached for good.
export async function GET(_request: NextRequest, { params }: HostedFileRouteProps) {
  const { id, path } = await params;
  const filePath = path.join("/");
  if (!isSafeHostedFilePath(filePath)) {
    return new NextResponse("Not found", { status: 404 });
  }

  const file = await prisma.hostedFile.findUnique({
    where: { pageId_path: { pageId: id, path: filePath } },
    select: { contentType: true, data: true },
  });
  if (!file) {
    return new NextResponse("Not found", { status: 404 });
  }

  return new NextResponse(new Uint8Array(file.data), {
    status: 200,
    headers: {
      "content-type": file.contentType,
      "cache-control": "public, max-age=31536000, s-maxage=31536000, immutable",
    },
  });
}
