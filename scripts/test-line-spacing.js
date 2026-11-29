import test from "node:test";
import assert from "node:assert/strict";
import { getLineJoins, getPageWords, respaceText } from "../src/reader/line-spacing.js";

const item = (str, y, hasEOL = false) => ({ str, transform: [10, 0, 0, 10, 50, y], height: 10, hasEOL });

test("glued words at a line end get their space back", () => {
  const items = [
    item("Large language models mediate how", 700, true),
    item("researchers read papers, yet the", 688, true),
    item("interfaces remain unchanged and", 676, true),
    item("trans-", 664, true),
    item("formers are new.", 652)
  ];
  const joins = getLineJoins(items);
  assert.deepEqual(joins, [["how", "researchers"], ["the", "interfaces"], ["and", "trans-"]]);
  assert.equal(
    respaceText("models mediate howresearchers read papers, yet theinterfaces remain unchanged andtrans-formers", joins),
    "models mediate how researchers read papers, yet the interfaces remain unchanged and trans-formers"
  );
});

test("only whole glued words are split, and spaced text is left as is", () => {
  const joins = [["a", "nd"], ["the", "interfaces"]];
  const pageText = getPageWords([item("brand and the", 700, true), item("a", 688, true), item("nd the interfaces", 676)]);
  assert.equal(respaceText("brand and theinterfaces", joins, pageText), "brand and the interfaces");
  assert.equal(respaceText("the interfaces", joins), "the interfaces");
});

test("lines that already end in a space are not joins", () => {
  assert.deepEqual(getLineJoins([item("how ", 700, true), item("researchers", 688)]), []);
});
