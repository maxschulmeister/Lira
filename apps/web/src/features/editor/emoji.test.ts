import { expect, test } from "bun:test";
import { EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { emojiRules, loadEmoji } from "./emoji";
import { richSchema } from "./rich-document";
import { emoticonsKey } from "../../state/browser-preferences";

test("emoticon preference is read on typing while named emoji remain enabled", async () => {
  await loadEmoji();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let enabled = true;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => key === emoticonsKey() ? JSON.stringify(enabled) : null },
  });
  try {
    const type = (text: string, input: string) => {
      let state = EditorState.create({
        schema: richSchema,
        doc: richSchema.node("doc", null, [richSchema.node("paragraph", null, richSchema.text(text))]),
        plugins: [emojiRules],
      });
      let changed = false;
      const view = {
        get state() { return state; },
        composing: false,
        dispatch(tr) { changed = true; state = state.apply(tr); },
      } as EditorView;
      const at = text.length + 1;
      emojiRules.props.handleTextInput?.call(emojiRules, view, at, at, input, () => state.tr);
      return changed;
    };
    expect(type(":)", " ")).toBe(true);
    enabled = false;
    expect(type(":)", " ")).toBe(false);
    expect(type(":slightly_smiling_face", ":")).toBe(true);
    enabled = true;
    expect(type(":)", " ")).toBe(true);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
