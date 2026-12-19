import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    trackedLink: { findUnique: vi.fn() },
    linkClick: { create: vi.fn() },
    hostedPage: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import { GET } from "../app/r/[slug]/route";
import {
  clearHostedPageCache,
  isSafeHostedFilePath,
  renderHostedPage,
} from "../lib/tracking/hosted-pages";

const link = {
  id: "link_1",
  workspaceId: "ws_1",
  automationId: "auto_1",
  destinationUrl: "https://claude.ai/artifact/abc",
  automation: { instagramAccountId: "ig_1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  clearHostedPageCache();
  mockPrisma.linkClick.create.mockResolvedValue({});
});

function call(slug: string) {
  return GET(
    new Request(`https://openreply.test/r/${slug}`) as Parameters<typeof GET>[0],
    { params: Promise.resolve({ slug }) }
  );
}

describe("hosted guide pages", () => {
  it("serves the hosted copy instead of redirecting, and still logs the click", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(link);
    mockPrisma.hostedPage.findUnique.mockResolvedValue({
      id: "page_1",
      html: '<html><head></head><body><img src="hero.jpg"><a href="#s2">Go</a></body></html>',
      updatedAt: new Date(1000),
      files: [{ path: "hero.jpg" }],
    });

    const response = await call("abc");

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('src="/p/page_1/1000/hero.jpg"');
    expect(body).toContain('href="#s2"');
    expect(mockPrisma.hostedPage.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId_sourceUrl: { workspaceId: "ws_1", sourceUrl: link.destinationUrl } },
      })
    );
    expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(1);
  });

  it("redirects as before when no copy is hosted", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(link);
    mockPrisma.hostedPage.findUnique.mockResolvedValue(null);

    const response = await call("abc");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(link.destinationUrl);
  });

  it("still redirects when the hosted page lookup fails", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(link);
    mockPrisma.hostedPage.findUnique.mockRejectedValue(new Error("db down"));

    const response = await call("abc");

    expect(response.status).toBe(302);
  });

  it("still opens the page when the click can't be logged", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(link);
    mockPrisma.linkClick.create.mockRejectedValue(new Error("db slow"));
    mockPrisma.hostedPage.findUnique.mockResolvedValue(null);

    const response = await call("abc");

    expect(response.status).toBe(302);
  });

  it("rewrites css url() references and leaves other links alone", () => {
    const html = renderHostedPage({
      id: "p",
      version: 7,
      filePaths: ["img/bg.png"],
      html: "<style>.a{background:url('img/bg.png')}</style><a href=\"https://x.com/img/bg.png\">x</a>",
    });
    expect(html).toContain("url('/p/p/7/img/bg.png')");
    expect(html).toContain('href="https://x.com/img/bg.png"');
  });

  it("rejects unsafe file paths", () => {
    expect(isSafeHostedFilePath("hero.jpg")).toBe(true);
    expect(isSafeHostedFilePath("css/site.css")).toBe(true);
    expect(isSafeHostedFilePath("../etc/passwd")).toBe(false);
    expect(isSafeHostedFilePath("/abs.png")).toBe(false);
  });
});
