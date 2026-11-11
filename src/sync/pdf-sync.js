import { getLocalPdfHashFromDocumentKey } from "../storage/document-key.js";
import { getLocalPdf, listLocalPdfs, restoreLocalPdf } from "../storage/local-pdf-store.js";
import { deleteMapOriginPdf } from "../storage/reader-notes-store.js";

// A copy kept for a mind map is only cleaned up once it has been unneeded for
// a while, so a map made moments ago (not in this sync's records yet) is safe.
const MAP_PDF_GRACE_MS = 10 * 60 * 1000;

// Brings saved PDFs in line with Drive after the library replica syncs:
// copies Drive lacks are uploaded, and copies that synced papers or mind maps
// need but this device lacks are downloaded. Imported PDFs are never deleted
// from Drive, so they stay recoverable. A copy kept only for a mind map is
// deleted, here and on Drive, once no mind map names it any more.
export async function syncLocalPdfs(client, entries, now = Date.now()) {
  const referenced = getReferencedPdfHashes(entries);
  const [localRecords, remote] = await Promise.all([listLocalPdfs(), client.listPdfFiles()]);
  const local = new Map(localRecords.map((record) => [record.sha256, record]));
  let uploaded = 0;
  let downloaded = 0;
  let deleted = 0;

  for (const [sha256, record] of local) {
    if (record.origin !== "map" || referenced.has(sha256) || now - (record.createdAt || 0) < MAP_PDF_GRACE_MS) continue;
    if (await deleteMapOriginPdf(sha256)) {
      local.delete(sha256);
      deleted += 1;
    }
  }
  for (const [sha256, file] of remote) {
    if (file.origin !== "map" || referenced.has(sha256) || local.has(sha256)) continue;
    await client.deleteFile(file.id);
    remote.delete(sha256);
    deleted += 1;
  }

  for (const [sha256, record] of local) {
    if (remote.has(sha256) || !record?.blob) continue;
    await client.uploadPdf(sha256, record.blob, record.name, record.origin || "");
    uploaded += 1;
  }
  for (const sha256 of referenced) {
    if (local.has(sha256) || !remote.has(sha256)) continue;
    const file = remote.get(sha256);
    await restoreLocalPdf({ sha256, blob: await client.downloadPdf(file.id), name: file.name, origin: file.origin });
    downloaded += 1;
  }
  return { uploaded, downloaded, deleted };
}

// Downloads one copy on demand, e.g. when its viewer opens before sync ran.
export async function fetchLocalPdfFromDrive(client, sha256) {
  if (await getLocalPdf(sha256)) return true;
  const file = (await client.listPdfFiles()).get(sha256);
  if (!file) return false;
  await restoreLocalPdf({ sha256, blob: await client.downloadPdf(file.id), name: file.name, origin: file.origin });
  return true;
}

// PDFs the synced library needs: imported papers ("pdf:<hash>") and the copy
// each mind map was made on.
export function getReferencedPdfHashes(entries) {
  const hashes = new Set();
  for (const [id, entry] of Object.entries(entries || {})) {
    if (entry?.deleted) continue;
    const [store, key] = JSON.parse(id);
    if (store === "papers") {
      const hash = getLocalPdfHashFromDocumentKey(key);
      if (hash) hashes.add(hash);
    } else if (store === "mindMaps" && /^[0-9a-f]{64}$/.test(entry.value?.pdfSha256 || "")) {
      hashes.add(entry.value.pdfSha256);
    }
  }
  return hashes;
}
