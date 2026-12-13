import { expect, test } from "bun:test";
import { fromEditorDocument, toEditorDocument } from "./rich-document";

const line = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const image = {
  type: "mediaSingle",
  attrs: { layout: "align-start", width: 320, widthType: "pixel" },
  content: [{ type: "media", attrs: { type: "file", id: "image-1", collection: "", alt: "shot.png", width: 320, height: 480 } }],
};
const code = { type: "codeBlock", attrs: { language: "ts" }, content: [{ type: "text", text: "run()" }] };

test("a list item that starts with an image or code shows as a list and saves back as Jira holds it", () => {
  const doc = {
    type: "doc" as const,
    version: 1 as const,
    content: [
      {
        type: "orderedList",
        attrs: { order: 1 },
        content: [
          { type: "listItem", content: [line("Open the entry")] },
          { type: "listItem", content: [image, line("Assign the role")] },
          { type: "listItem", content: [code, line("Save it")] },
        ],
      },
    ],
  };
  const editor = toEditorDocument(doc);

  expect(editor.firstChild?.type.name).toBe("orderedList");
  expect(editor.firstChild?.childCount).toBe(3);
  expect(fromEditorDocument(editor)).toEqual(doc);
});


import { EditorState } from "prosemirror-state";
import { history, redo, undo } from "prosemirror-history";
import { toggleMark } from "prosemirror-commands";
import {
  sameDocument,
  type AdfDocument,
  type AdfNode,
} from "@lira/shared/document";
import { richSchema } from "./rich-document";

type CorpusEntry = {
  name: string;
  doc: AdfDocument;
  /** Optional normalized expected doc when intentional normalization applies (e.g. empty text removal). */
  expected?: AdfDocument;
};

/** Independent synthetic ADF corpus covering editable, preserved read-only, and unknown Jira ADF constructs. */
const ADF_CORPUS: CorpusEntry[] = [
  {
    name: "nested-lists-and-quotes",
    doc: {
      type: "doc",
      version: 1,
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Editable intro sentence." }] },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "Outer bullet" }] },
                {
                  type: "orderedList",
                  attrs: { order: 3 },
                  content: [
                    {
                      type: "listItem",
                      content: [{ type: "paragraph", content: [{ type: "text", text: "Inner ordered" }] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "blockquote",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "Quoted text", marks: [{ type: "em" }] }] },
          ],
        },
      ],
    },
  },
  {
    name: "table-with-merged-cells-and-extra-attrs",
    doc: {
      type: "doc",
      version: 1,
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Table intro." }] },
        {
          type: "table",
          attrs: { isNumberColumnEnabled: false, layout: "wide", localId: "tbl-1" },
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: { colspan: 2, rowspan: 1, colwidth: [180, 220], background: "#deebff" },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Merged Header" }] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { colspan: 1, rowspan: 1, colwidth: [180], background: "#fffae6" },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Cell A" }] }],
                },
                {
                  type: "tableCell",
                  attrs: { colspan: 1, rowspan: 1, colwidth: [220] },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Cell B" }] }],
                },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    name: "panels-expand-tasks-and-inline-atoms",
    doc: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Owner " },
            { type: "mention", attrs: { id: "acc-42", text: "@Alex", accessLevel: "CONTAINER" } },
            { type: "text", text: " " },
            { type: "emoji", attrs: { shortName: ":rocket:", id: "1f680", text: "🚀" } },
            { type: "text", text: " due " },
            { type: "date", attrs: { timestamp: "1796601600000" } },
            { type: "text", text: " " },
            { type: "status", attrs: { text: "IN REVIEW", color: "blue", localId: "st-1", style: "" } },
          ],
        },
        {
          type: "panel",
          attrs: { panelType: "warning" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "Watch out" }] }],
        },
        {
          type: "expand",
          attrs: { title: "Release checklist" },
          content: [
            {
              type: "taskList",
              attrs: { localId: "tl-1" },
              content: [
                { type: "taskItem", attrs: { localId: "ti-1", state: "DONE" }, content: [{ type: "text", text: "Ship" }] },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    name: "code-cards-and-media",
    doc: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            { type: "inlineCard", attrs: { url: "https://example.atlassian.net/browse/TEST-9" } },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "typescript" },
          content: [{ type: "text", text: "const x = 1;" }],
        },
        {
          type: "mediaSingle",
          attrs: { layout: "center", width: 760 },
          content: [{ type: "media", attrs: { id: "m-1", type: "file", collection: "", width: 800, height: 600 } }],
        },
        {
          type: "mediaGroup",
          content: [{ type: "media", attrs: { id: "m-2", type: "file", collection: "" } }],
        },
      ],
    },
  },
  {
    name: "unknown-nodes-unknown-marks-and-extra-attrs",
    doc: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          attrs: { localId: "p-1" },
          marks: [{ type: "alignment", attrs: { align: "center" } }],
          content: [
            { type: "text", text: "Edit me " },
            {
              type: "text",
              text: "annotated",
              marks: [
                { type: "strong" },
                { type: "annotation", attrs: { id: "ann-1", annotationType: "inlineComment" } },
              ],
            },
            {
              type: "text",
              text: " linked",
              marks: [{ type: "link", attrs: { href: "https://example.com", title: "Spec", __custom: 7 } }],
            },
          ],
        },
        {
          type: "decisionList",
          attrs: { localId: "dl-1" },
          content: [
            { type: "decisionItem", attrs: { localId: "di-1", state: "DECIDED" }, content: [{ type: "text", text: "Keep opaque" }] },
          ],
        },
        {
          type: "customExtension",
          attrs: { extensionKey: "com.acme.widget", parameters: { mode: "compact" } },
        },
      ],
    },
  },
  {
    name: "empty-text-normalization",
    doc: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "" },
            { type: "text", text: "Real text" },
          ],
        },
      ],
    },
    expected: {
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text: "Real text" }] }],
    },
  },
];

function firstDiffPath(expected: unknown, actual: unknown, path = "$"): string | null {
  if (expected === actual) return null;
  if (typeof expected !== typeof actual || expected === null || actual === null) {
    return `${path}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const len = Math.max(expected.length, actual.length);
    for (let i = 0; i < len; i++) {
      const diff = firstDiffPath(expected[i], actual[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof expected === "object" && typeof actual === "object") {
    const keys = new Set([...Object.keys(expected as object), ...Object.keys(actual as object)]);
    for (const key of [...keys].sort()) {
      const diff = firstDiffPath(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        `${path}.${key}`,
      );
      if (diff) return diff;
    }
  }
  return null;
}

function assertPreserved(context: { seed?: number; docName: string; sequence: string[] }, expected: AdfNode, actual: AdfNode) {
  if (!sameDocument(expected, actual)) {
    const diff = firstDiffPath(expected, actual);
    throw new Error(
      `Document integrity violation in "${context.docName}": ${diff}\n${JSON.stringify({ ...context, expected, actual }, null, 2)}`,
    );
  }
}

function seededRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("property round-trip: every document in the synthetic ADF corpus survives adf -> editor -> adf", () => {
  for (const entry of ADF_CORPUS) {
    const actual = fromEditorDocument(toEditorDocument(entry.doc));
    const expected = entry.expected ?? entry.doc;
    assertPreserved({ docName: entry.name, sequence: ["open", "serialize"] }, expected, actual);
  }
});

test("real ProseMirror transactions edit one region while keeping every untouched region intact (including undo/redo)", () => {
  for (const entry of ADF_CORPUS.filter((e) => !e.expected)) {
    let state = EditorState.create({
      schema: richSchema,
      doc: toEditorDocument(entry.doc),
      plugins: [history()],
    });
    const seq: string[] = ["mount"];

    // Insert text at the start of the first paragraph (pos 1) and toggle bold on it.
    state = state.apply(state.tr.insertText("Edited: ", 1));
    seq.push("insertText");
    toggleMark(richSchema.marks.strong!)(state, (tr) => {
      state = state.apply(tr);
    });
    seq.push("toggleMark(strong)");

    const edited = fromEditorDocument(state.doc);
    // Every block AFTER index 0 must remain structurally identical to the original document.
    expect(edited.content?.length).toBe(entry.doc.content?.length);
    for (let i = 1; i < (entry.doc.content?.length ?? 0); i++) {
      assertPreserved(
        { docName: `${entry.name}[block ${i}]`, sequence: seq },
        entry.doc.content![i]!,
        edited.content![i]!,
      );
    }

    // Undo restores the original document cleanly; redo re-applies cleanly.
    while (undo(state, (tr) => { state = state.apply(tr); })) seq.push("undo");
    assertPreserved({ docName: entry.name, sequence: seq }, entry.doc, fromEditorDocument(state.doc));
    while (redo(state, (tr) => { state = state.apply(tr); })) seq.push("redo");
    for (let i = 1; i < (entry.doc.content?.length ?? 0); i++) {
      assertPreserved(
        { docName: `${entry.name}[block ${i} after redo]`, sequence: seq },
        entry.doc.content![i]!,
        fromEditorDocument(state.doc).content![i]!,
      );
    }
  }
});

test("reproducible seeded editor exploration preserves untouched regions across random edit sequences", () => {
  const seed = Number(process.env.DOC_EXPLORE_SEED ?? 2026);
  const steps = Number(process.env.DOC_EXPLORE_STEPS ?? 25);
  const rng = seededRng(seed);
  const editableCorpus = ADF_CORPUS.filter((e) => !e.expected);

  for (let i = 0; i < steps; i++) {
    const entry = editableCorpus[Math.floor(rng() * editableCorpus.length)]!;
    let state = EditorState.create({
      schema: richSchema,
      doc: toEditorDocument(entry.doc),
      plugins: [history()],
    });
    const seq: string[] = [];
    for (let op = 0; op < 4; op++) {
      const r = rng();
      if (r < 0.45) {
        state = state.apply(state.tr.insertText(`w${i}_${op} `, 1));
        seq.push(`insert(w${i}_${op})`);
      } else if (r < 0.7) {
        if (state.doc.firstChild && state.doc.firstChild.content.size > 4) {
          state = state.apply(state.tr.delete(1, 3));
          seq.push("delete(1..3)");
        }
      } else if (r < 0.85) {
        undo(state, (tr) => { state = state.apply(tr); });
        seq.push("undo");
      } else {
        redo(state, (tr) => { state = state.apply(tr); });
        seq.push("redo");
      }
      const out = fromEditorDocument(state.doc);
      for (let b = 1; b < (entry.doc.content?.length ?? 0); b++) {
        assertPreserved({ seed, docName: `${entry.name}[block ${b}]`, sequence: seq }, entry.doc.content![b]!, out.content![b]!);
      }
    }
  }
});

test("mutation proofs: document integrity harness catches dropped unknown marks, stripped attrs, reordered cells, and detached media", () => {
  // Defect 1: drop an unknown mark (annotation)
  const unknownEntry = ADF_CORPUS.find((e) => e.name === "unknown-nodes-unknown-marks-and-extra-attrs")!;
  const brokenMark = structuredClone(fromEditorDocument(toEditorDocument(unknownEntry.doc)));
  brokenMark.content![0]!.content![1]!.marks = [{ type: "strong" }];
  expect(() => assertPreserved({ docName: "probe-drop-mark", sequence: ["mutate"] }, unknownEntry.doc, brokenMark)).toThrow(/annotation/);

  // Defect 2: strip an extra attribute (tableCell.attrs.background)
  const tableEntry = ADF_CORPUS.find((e) => e.name === "table-with-merged-cells-and-extra-attrs")!;
  const brokenAttr = structuredClone(fromEditorDocument(toEditorDocument(tableEntry.doc)));
  delete brokenAttr.content![1]!.content![1]!.content![0]!.attrs!.background;
  expect(() => assertPreserved({ docName: "probe-strip-attr", sequence: ["mutate"] }, tableEntry.doc, brokenAttr)).toThrow(/background/);

  // Defect 3: reorder table cells
  const brokenOrder = structuredClone(fromEditorDocument(toEditorDocument(tableEntry.doc)));
  brokenOrder.content![1]!.content![1]!.content!.reverse();
  expect(() => assertPreserved({ docName: "probe-reorder-cells", sequence: ["mutate"] }, tableEntry.doc, brokenOrder)).toThrow(/Cell A/);

  // Defect 4: detach a media node
  const mediaEntry = ADF_CORPUS.find((e) => e.name === "code-cards-and-media")!;
  const brokenMedia = structuredClone(fromEditorDocument(toEditorDocument(mediaEntry.doc)));
  brokenMedia.content = brokenMedia.content!.filter((n) => n.type !== "mediaSingle");
  expect(() => assertPreserved({ docName: "probe-detach-media", sequence: ["mutate"] }, mediaEntry.doc, brokenMedia)).toThrow(/mediaSingle/);
});
