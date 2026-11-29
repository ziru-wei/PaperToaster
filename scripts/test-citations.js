import test from "node:test";
import assert from "node:assert/strict";
import {
  findAuthorYearCitationAt,
  findBracketCitationAt,
  findReferenceEntries,
  guessReferenceFields,
  isReferencesHeading,
  joinLines,
  matchEntriesByAuthorYear,
  matchEntriesByLabel,
  matchEntryForDestination,
  parseCitationLabels
} from "../src/reader/citations.js";

// One text item per line, the way PDF.js often hands them over.
function page(pageNumber, rows, { width = 612, height = 792 } = {}) {
  return {
    pageNumber,
    width,
    height,
    items: rows.map(([x, y, text]) => ({ text, x, y, width: text.length * 4.2, height: 8, fontSize: 8 }))
  };
}

test("references headings in their usual spellings", () => {
  for (const heading of ["References", "REFERENCES", "R EFERENCES", "7 References", "VII. REFERENCES", "Bibliography", "Works Cited"]) {
    assert.equal(isReferencesHeading(heading), true, heading);
  }
  for (const text of ["References to prior work show that", "Reference frames", "Related Work"]) {
    assert.equal(isReferencesHeading(text), false, text);
  }
});

test("a two-column numbered list is split by label, column by column", () => {
  const rows = [[60, 80, "Conclusion text that ends the paper body."], [60, 100, "REFERENCES"]];
  let y = 120;
  for (let n = 1; n <= 6; n += 1) {
    rows.push([60, y, `[${n}] A. Author and B. Writer, “Paper number ${n},” in Proc.`]);
    rows.push([72, y + 10, `Venue, 20${10 + n}, pp. 1–10.`]);
    rows.push([330, y, `[${n + 6}] C. Person, “Right column paper ${n + 6},” Journal,`]);
    rows.push([342, y + 10, "vol. 3, 2001."]);
    y += 24;
  }
  const { style, entries } = findReferenceEntries([page(1, rows)]);
  assert.equal(style, "bracket");
  assert.deepEqual(entries.map((entry) => entry.label), ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]);
  assert.equal(entries[0].text, "[1] A. Author and B. Writer, “Paper number 1,” in Proc. Venue, 2011, pp. 1–10.");
  assert.equal(entries[6].column, 1);
  assert.equal(guessReferenceFields(entries[6].text).title, "Right column paper 7");
});

test("an unlabeled list is split at each hanging first line", () => {
  const rows = [
    [72, 100, "References"],
    [72, 120, "Crolla, K. (2018). Building Simplexity: The “more or less” of post-digital"],
    [90, 132, "architecture practice [PhD Thesis]. RMIT University."],
    [72, 150, "Fazel, A., & Izadi, A. (2018). An interactive augmented reality tool for constructing"],
    [90, 162, "free-form modular surfaces. Automation in Construction, 85, 135-145."],
    [72, 180, "Goepel, G. (2019). Augmented Construction. In ACADIA 2019 (pp. 430-437)."],
    [90, 192, "The Association for Computer Aided Design in Architecture."]
  ];
  const { style, entries } = findReferenceEntries([page(1, rows)]);
  assert.equal(style, "indent");
  assert.equal(entries.length, 3);
  assert.equal(guessReferenceFields(entries[0].text).title, "Building Simplexity: The “more or less” of post-digital architecture practice");
  assert.equal(guessReferenceFields(entries[1].text).title, "An interactive augmented reality tool for constructing free-form modular surfaces");
});

test("an appendix after the references ends the list", () => {
  const rows = [
    [72, 100, "References"],
    [72, 120, "[1] A. Author. 2020. A paper title. In Proc. CHI."],
    [72, 140, "[2] B. Author. 2021. Another paper. In Proc. UIST."],
    [72, 160, "A Appendix"],
    [72, 180, "[3] This is a numbered list in the appendix."]
  ];
  const { entries } = findReferenceEntries([page(1, rows)]);
  assert.deepEqual(entries.map((entry) => entry.label), ["1", "2"]);
});

test("words broken across lines are joined", () => {
  assert.equal(joinLines(["Roombots: reconfig-", "urable robots"]), "Roombots: reconfigurable robots");
  assert.equal(joinLines(["Human-", "Robot Interaction"]), "Human-Robot Interaction");
  assert.equal(joinLines(["https://doi.org/10.1016/j.autcon.", "2017.10.015"]), "https://doi.org/10.1016/j.autcon.2017.10.015");
});

test("a link destination finds the entry that starts there", () => {
  const entries = [
    { label: "40", pageNumber: 12, x: 318, y: 470, lines: [{ right: 560 }] },
    { label: "41", pageNumber: 12, x: 318, y: 493, lines: [{ right: 560 }] },
    { label: "21", pageNumber: 12, x: 54, y: 493, lines: [{ right: 296 }] }
  ];
  assert.equal(matchEntryForDestination(entries, 12, 317.9, 492.1).label, "41");
  assert.equal(matchEntryForDestination(entries, 12, 53, 490).label, "21");
  assert.equal(matchEntryForDestination(entries, 3, 53, 490), null);
});

test("bracket citations: lists, ranges, and the bracket around the pointer", () => {
  assert.deepEqual(parseCitationLabels("3, 5-7"), ["3", "5", "6", "7"]);
  assert.deepEqual(parseCitationLabels("12–14; 2"), ["12", "13", "14", "2"]);
  assert.equal(parseCitationLabels("a"), null);
  assert.equal(parseCitationLabels("Fig. 3"), null);
  const text = "physical spaces [41, 43, 52]. Beyond";
  const found = findBracketCitationAt(text, text.indexOf("43") + 1);
  assert.deepEqual(found.labels, ["41", "43", "52"]);
  assert.equal(text.slice(found.start, found.end), "[41, 43, 52]");
  assert.equal(findBracketCitationAt(text, text.indexOf("Beyond")), null);
  assert.equal(findBracketCitationAt("see [x] and", 6), null);
});

test("author-year citations, parenthetical and narrative", () => {
  const text = "global and local matters (Crolla, 2018; Fazel & Izadi, 2018). It presents";
  const found = findAuthorYearCitationAt(text, text.indexOf("Izadi"));
  assert.deepEqual(found.keys, [{ surname: "Crolla", year: "2018" }, { surname: "Fazel", year: "2018" }]);
  const etAl = findAuthorYearCitationAt("built (Jahn et al., 2018) in", 12);
  assert.deepEqual(etAl.keys, [{ surname: "Jahn", year: "2018" }]);
  const narrative = "as Goepel (2019) argued";
  const told = findAuthorYearCitationAt(narrative, narrative.indexOf("2019"));
  assert.deepEqual(told.keys, [{ surname: "Goepel", year: "2019" }]);
  assert.equal(narrative.slice(told.start, told.end), "Goepel (2019)");
  assert.equal(findAuthorYearCitationAt("the results (see Table 2) show", 15), null);
});

test("citations are matched to entries by label and by author and year", () => {
  const entries = [
    { label: "1", text: "[1] J. Goetz, S. Kiesler. Matching robot appearance. 2003." },
    { label: "2", text: "[2] A. Sprowitz. Roombots. 2010." },
    { label: "", text: "Jahn, G., Newnham, C., & Beanland, M. (2018). Making in Mixed Reality." },
    { label: "", text: "Jahn, G., Newnham, C., Hahm, S., & Pantic, I. (2019). Steampunk pavilion." },
    { label: "", text: "Mežа, S., Turk, Ž., & Dolenc, M. (2015). Measuring the potential of AR." }
  ];
  assert.deepEqual(matchEntriesByLabel(entries, ["2", "9", "1"]).map((entry) => entry.label), ["2", "1"]);
  assert.match(matchEntriesByAuthorYear(entries, [{ surname: "Jahn", year: "2019" }])[0].text, /Steampunk/);
  assert.match(matchEntriesByAuthorYear(entries, [{ surname: "Jahn", year: "2018" }])[0].text, /Making/);
  assert.equal(matchEntriesByAuthorYear(entries, [{ surname: "Turk", year: "2015" }]).length, 1);
  assert.equal(matchEntriesByAuthorYear(entries, [{ surname: "Nobody", year: "2015" }]).length, 0);
});

test("reference fields: DOI, arXiv id, year and title in common styles", () => {
  const acm = guessReferenceFields("[47] Ross Mead and Maja J. Matarić. 2017. Autonomous human—robot proxemics: socially aware navigation based on interaction potential. Auton. Robots 41, 5 (June 2017), 1189–1201. doi:10.1007/s10514-016-9572-2");
  assert.equal(acm.doi, "10.1007/s10514-016-9572-2");
  assert.equal(acm.year, 2017);
  assert.equal(acm.title, "Autonomous human—robot proxemics: socially aware navigation based on interaction potential");

  const ieee = guessReferenceFields("[3] D. Sirkin, B. Mok, S. Yang, and W. Ju, “Mechanical ottoman: how robotic furniture offers and withdraws support,” in Proceedings of the Tenth Annual ACM/IEEE International Conference on Human-Robot Interaction, 2015, pp. 11–18.");
  assert.equal(ieee.title, "Mechanical ottoman: how robotic furniture offers and withdraws support");
  assert.equal(ieee.year, 2015);

  const arxiv = guessReferenceFields("[52] Physical Intelligence, Kevin Black, and Ury Zhilinsky. 2025. π0.5: a Vision-Language-Action Model with Open-World Generalization. arXiv preprint arXiv:2504.16054 (2025).");
  assert.equal(arxiv.arxiv, "2504.16054");

  const neurips = guessReferenceFields("[1] Ashish Vaswani, Noam Shazeer, and Illia Polosukhin. Attention is all you need. In Advances in Neural Information Processing Systems, pages 5998–6008, 2017.");
  assert.equal(neurips.title, "Attention is all you need");
  assert.equal(neurips.year, 2017);
});

test("reference lookup uses the DOI, then the title, and caches the answer", async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
  };
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    if (String(url).startsWith("https://api.crossref.org/works?")) {
      return Response.json({ message: { items: [
        { title: ["Something else entirely"], DOI: "10.1/x" },
        { title: ["Measuring the potential of augmented reality in civil engineering"], DOI: "10.1016/J.ADVENGSOFT.2015.06.005", author: [{ given: "Sebastjan", family: "Meža" }], issued: { "date-parts": [[2015]] }, "container-title": ["Advances in Engineering Software"] }
      ] } });
    }
    return new Response("{}", { status: 404 });
  };
  const { lookupReferenceMetadata } = await import("../src/reader/reference-metadata.js");
  const fields = guessReferenceFields("Meža, S., Turk, Ž., & Dolenc, M. (2015). Measuring the potential of augmented reality in civil engineering. Advances in Engineering Software, 90, 1-10.");
  const metadata = await lookupReferenceMetadata(fields);
  assert.equal(metadata.title, "Measuring the potential of augmented reality in civil engineering");
  assert.equal(metadata.doi, "10.1016/j.advengsoft.2015.06.005");
  assert.equal(metadata.year, 2015);
  assert.ok(requests.some((url) => url.includes("query.bibliographic=")));
  const count = requests.length;
  assert.equal((await lookupReferenceMetadata(fields)).title, metadata.title);
  assert.equal(requests.length, count, "the second lookup is answered from the cache");
});

test("a DOI broken over a line is put back together", async () => {
  const { extractDoi } = await import("../src/reader/citations.js");
  const chi = "Chek Tien Tan and Steven Wong. 2025. Exploring the Impact of Avatar Representations in AI Chatbot Tutors on Learning Experiences. In Proceedings of the 2025 CHI Conference on Human Factors in Computing Systems (CHI ’25). ACM, Article 1072, 12 pages. doi:10.1145/3706598. 3713456";
  assert.equal(guessReferenceFields(chi).doi, "10.1145/3706598.3713456");
  assert.equal(extractDoi("doi:10.1016/j.autcon. 2017.10.015"), "10.1016/j.autcon.2017.10.015");
  assert.equal(extractDoi("doi:10.1109/AMC.2006.1631755 In Proc"), "10.1109/amc.2006.1631755");
  assert.equal(extractDoi("https://doi.org/10.1145/3654777.3676350. Accessed 2024."), "10.1145/3654777.3676350");
  assert.equal(extractDoi("doi:10.1007/s10514-016-9572-2 (2017)"), "10.1007/s10514-016-9572-2");
});

test("a proceedings volume or an unrelated record is not taken for the cited paper", async () => {
  const { describesReference } = await import("../src/reader/reference-metadata.js");
  const fields = guessReferenceFields("Chek Tien Tan and Steven Wong. 2025. Exploring the Impact of Avatar Representations in AI Chatbot Tutors on Learning Experiences. In Proceedings of the 2025 CHI Conference on Human Factors in Computing Systems (CHI ’25). doi:10.1145/3706598.3713456");
  assert.equal(describesReference({ title: "Proceedings of the 2025 CHI Conference on Human Factors in Computing Systems" }, fields), false);
  assert.equal(describesReference({ title: "Some Other Paper About Robots" }, fields), false);
  assert.equal(describesReference({ title: "Exploring the impact of avatar representations in AI chatbot tutors on learning experiences" }, fields), true);
  const ieee = guessReferenceFields("[3] D. Sirkin and W. Ju, “Mechanical ottoman: how robotic furniture offers and withdraws support,” in Proc. HRI, 2015.");
  assert.equal(describesReference({ title: "Mechanical Ottoman: How Robotic Furniture Offers and Withdraws Support" }, ieee), true);
});

test("a DOI that leads to the proceedings falls back to the title", async () => {
  const storage = new Map();
  globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  globalThis.fetch = async (url) => {
    const text = decodeURIComponent(String(url));
    if (text.startsWith("https://api.crossref.org/works/10.9999/vol")) {
      return Response.json({ message: { title: ["Proceedings of the 2025 CHI Conference on Human Factors in Computing Systems"], DOI: "10.9999/vol" } });
    }
    if (text.startsWith("https://api.crossref.org/works?")) {
      return Response.json({ message: { items: [{ title: ["A Study of Paper Toasters in the Wild"], DOI: "10.9999/vol.42", issued: { "date-parts": [[2025]] } }] } });
    }
    return new Response("{}", { status: 404 });
  };
  const { lookupReferenceMetadata } = await import("../src/reader/reference-metadata.js");
  const fields = guessReferenceFields("Ann Author. 2025. A Study of Paper Toasters in the Wild. In Proceedings of the 2025 CHI Conference on Human Factors in Computing Systems. doi:10.9999/vol");
  const metadata = await lookupReferenceMetadata(fields);
  assert.equal(metadata.title, "A Study of Paper Toasters in the Wild");
});
