import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * "Ver recibo" shows the recibo in the browser, so `?inline=1` serves a PDF inline. Any other type
 * stays an attachment whatever the query says: an uploaded HTML or SVG file shown inline would run
 * on this origin.
 */

const { getAccessContextMock, getFileContentMock } = vi.hoisted(() => ({
  getAccessContextMock: vi.fn(),
  getFileContentMock: vi.fn(),
}));

vi.mock("@/lib/services/auth/auth-middleware", () => ({
  getAccessContext: getAccessContextMock,
  handleOptions: vi.fn(),
}));
vi.mock("@/lib/services/document-service", () => ({
  documentService: { getFileContent: getFileContentMock },
}));

import { GET } from "./route";

const download = (query = "") =>
  GET(new NextRequest(`http://localhost:3000/api/documents/doc-1/download${query}`), {
    params: Promise.resolve({ id: "doc-1" }),
  });

const file = (mimeType: string) => ({
  content: Buffer.from("%PDF-1.4"),
  mimeType,
  fileName: "recibo.pdf",
});

describe("GET /api/documents/[id]/download", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAccessContextMock.mockResolvedValue({ scopeUserId: "user-1" });
  });

  it("serves a PDF inline when asked, for Ver recibo", async () => {
    getFileContentMock.mockResolvedValue(file("application/pdf"));
    const res = await download("?inline=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(getFileContentMock).toHaveBeenCalledWith("user-1", "doc-1");
  });

  it("saves it as an attachment otherwise", async () => {
    getFileContentMock.mockResolvedValue(file("application/pdf"));
    expect((await download()).headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("never serves another type inline", async () => {
    getFileContentMock.mockResolvedValue(file("text/html"));
    expect((await download("?inline=1")).headers.get("Content-Disposition")).toMatch(
      /^attachment;/,
    );
  });
});
