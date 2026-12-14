import { describe, expect, it } from "vitest";

import { droppedFiles, onlyPdfs } from "./dropped-files";

const file = (name: string, type = "") => new File(["x"], name, { type });

function fileEntry(f: File) {
  return { isFile: true, isDirectory: false, file: (ok: (f: File) => void) => ok(f) };
}

/** A folder whose reader answers in batches of one, as a large folder does in Chrome. */
function dirEntry(children: unknown[]) {
  return {
    isFile: false,
    isDirectory: true,
    createReader: () => {
      const left = [...children];
      return { readEntries: (ok: (batch: unknown[]) => void) => ok(left.splice(0, 1)) };
    },
  };
}

const transfer = (entries: unknown[]) =>
  ({
    files: [],
    items: entries.map((entry) => ({ kind: "file", webkitGetAsEntry: () => entry })),
  }) as unknown as DataTransfer;

describe("droppedFiles", () => {
  it("opens a dropped folder, at any depth", async () => {
    const a = file("jan.pdf");
    const b = file("fev.pdf");
    const c = file("notas.txt");
    const { files, fromFolder } = await droppedFiles(
      transfer([dirEntry([fileEntry(a), dirEntry([fileEntry(b), fileEntry(c)])])]),
    );
    expect(fromFolder).toBe(true);
    expect(files.map((f) => f.name).sort()).toEqual(["fev.pdf", "jan.pdf", "notas.txt"]);
  });

  it("uses the plain file list where the browser gives no entries", async () => {
    const a = file("jan.pdf");
    const { files, fromFolder } = await droppedFiles({ files: [a] } as unknown as DataTransfer);
    expect(files).toEqual([a]);
    expect(fromFolder).toBe(false);
  });
});

describe("onlyPdfs", () => {
  it("keeps PDFs by type or by name and counts the rest", () => {
    const { pdfs, skipped } = onlyPdfs([
      file("a.PDF"),
      file("b", "application/pdf"),
      file("c.jpg", "image/jpeg"),
    ]);
    expect(pdfs.map((f) => f.name)).toEqual(["a.PDF", "b"]);
    expect(skipped).toBe(1);
  });
});
