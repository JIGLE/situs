/**
 * The files a drag and drop brings, folders opened: a folder of recibos dropped on the sheet gives
 * every file inside it, at any depth. `webkitGetAsEntry` is how every current browser exposes a
 * dropped folder; where an item has none, the plain file list is used.
 */

const isPdf = (file: File) =>
  file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");

/** Recibos only: a folder holds other files too, which are counted, not reported one by one. */
export function onlyPdfs(files: File[]): { pdfs: File[]; skipped: number } {
  const pdfs = files.filter(isPdf);
  return { pdfs, skipped: files.length - pdfs.length };
}

function readAll(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  // readEntries answers in batches (100 in Chrome): call it until it answers none.
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    const next = () =>
      reader.readEntries((batch) => {
        if (batch.length === 0) return resolve(all);
        all.push(...batch);
        next();
      }, reject);
    next();
  });
}

async function filesIn(entry: FileSystemEntry): Promise<File[]> {
  if (entry.isFile) {
    return new Promise((resolve, reject) =>
      (entry as FileSystemFileEntry).file((file) => resolve([file]), reject),
    );
  }
  if (entry.isDirectory) {
    const children = await readAll((entry as FileSystemDirectoryEntry).createReader());
    return (await Promise.all(children.map(filesIn))).flat();
  }
  return [];
}

export async function droppedFiles(
  data: DataTransfer,
): Promise<{ files: File[]; fromFolder: boolean }> {
  // The entries must be taken before the first await: the drop's data is gone once it returns.
  const entries = Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.() ?? null);
  if (entries.length === 0 || entries.some((entry) => entry === null)) {
    return { files: Array.from(data.files ?? []), fromFolder: false };
  }
  const present = entries as FileSystemEntry[];
  const files = (await Promise.all(present.map(filesIn))).flat();
  return { files, fromFolder: present.some((entry) => entry.isDirectory) };
}
