import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import {
  findDuplicatePaper,
  findOlderSameTitlePapers,
  normalizePaperTitleForMatch
} from "../src/storage/duplicate-papers.js";
import { findDuplicateOfLibraryPaper } from "../src/document/duplicate-paper-check.js";
import { dismissLibraryPaperDuplicate } from "../src/storage/library-store.js";
import { PAPER_STORE, openPaperDatabase, transactionDone } from "../src/storage/paper-database.js";
import { PAPER_METADATA_STATUS, savePaperMetadata } from "../src/storage/paper-metadata-store.js";

const local = {};
globalThis.chrome = {
  runtime: { getManifest: () => ({ oauth2: { client_id: "test" } }), sendMessage: async () => {} },
  storage: { local: {
    get: async () => ({}),
    set: async (patch) => { Object.assign(local, patch); },
    remove: async () => {}
  } },
  alarms: { get: async () => null, create: async () => {}, clear: async () => {} }
};

const years = (map) => (paper) => map[paper.documentKey] ?? null;

test("titles match regardless of case, accents, punctuation and spacing", () => {
  assert.equal(
    normalizePaperTitleForMatch("  Attention Is All You Need! "),
    normalizePaperTitleForMatch("attention is   all you need")
  );
  assert.equal(normalizePaperTitleForMatch("Café: A Résumé"), "cafe a resume");
  assert.equal(normalizePaperTitleForMatch("BERT—Pre-training"), "bert pre training");
  assert.equal(normalizePaperTitleForMatch(""), "");
});

test("a newer paper with the same title and year is a duplicate of the older one", () => {
  const original = { documentKey: "a", title: "Deep Residual Learning", createdAt: 1 };
  const copy = { documentKey: "b", title: "deep residual learning.", createdAt: 2 };
  const duplicate = findDuplicatePaper(copy, [original, copy], years({ a: 2016, b: 2016 }));
  assert.equal(duplicate, original);
});

test("a different year is not a duplicate", () => {
  const original = { documentKey: "a", title: "Same Title", createdAt: 1 };
  const copy = { documentKey: "b", title: "Same Title", createdAt: 2 };
  assert.equal(findDuplicatePaper(copy, [original], years({ a: 2019, b: 2020 })), null);
});

test("an unknown year is not a duplicate", () => {
  const original = { documentKey: "a", title: "Same Title", createdAt: 1 };
  const copy = { documentKey: "b", title: "Same Title", createdAt: 2 };
  assert.equal(findDuplicatePaper(copy, [original], years({ a: 2020 })), null);
  assert.equal(findDuplicatePaper(copy, [original], years({ b: 2020 })), null);
});

test("only the newer copy is flagged", () => {
  const original = { documentKey: "a", title: "Same Title", createdAt: 1 };
  const copy = { documentKey: "b", title: "Same Title", createdAt: 2 };
  assert.equal(findDuplicatePaper(original, [original, copy], years({ a: 2020, b: 2020 })), null);
});

test("a dismissed pair is not flagged again", () => {
  const original = { documentKey: "a", title: "Same Title", createdAt: 1 };
  const copy = { documentKey: "b", title: "Same Title", createdAt: 2, duplicateDismissedKeys: ["a"] };
  assert.deepEqual(findOlderSameTitlePapers(copy, [original]), []);
});

test("the oldest matching paper is reported", () => {
  const first = { documentKey: "a", title: "T", createdAt: 1 };
  const second = { documentKey: "b", title: "T", createdAt: 2 };
  const copy = { documentKey: "c", title: "T", createdAt: 3 };
  assert.equal(findDuplicatePaper(copy, [second, first], years({ a: 2020, b: 2020, c: 2020 })), first);
});

test("a library paper repeating an older paper's title and year is found, until kept", async () => {
  const db = await openPaperDatabase();
  const tx = db.transaction(PAPER_STORE, "readwrite");
  const done = transactionDone(tx);
  tx.objectStore(PAPER_STORE).put({ documentKey: "url:old", title: "Graph Attention Networks", createdAt: 100 });
  tx.objectStore(PAPER_STORE).put({ documentKey: "url:new", title: "graph attention networks", createdAt: 200 });
  tx.objectStore(PAPER_STORE).put({ documentKey: "url:other", title: "Graph Attention Networks", createdAt: 50 });
  await done;
  await savePaperMetadata("url:old", { status: PAPER_METADATA_STATUS.OK, metadata: { year: 2018 } });
  await savePaperMetadata("url:new", { status: PAPER_METADATA_STATUS.OK, metadata: { year: 2018 } });
  await savePaperMetadata("url:other", { status: PAPER_METADATA_STATUS.OK, metadata: { year: 2017 } });

  const duplicate = await findDuplicateOfLibraryPaper("url:new");
  assert.equal(duplicate.original.documentKey, "url:old");
  assert.equal(duplicate.year, 2018);
  assert.equal(await findDuplicateOfLibraryPaper("url:old"), null);

  await dismissLibraryPaperDuplicate("url:new", "url:old");
  assert.equal(await findDuplicateOfLibraryPaper("url:new"), null);
});
