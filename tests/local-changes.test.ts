import { describe, expect, it } from "vitest";

import { instructionEdit } from "../src/projection/local-change-capture.ts";
import { type ItemFiles, mergeChange, mergeText } from "../src/projection/local-changes.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (content: Uint8Array | undefined) => content === undefined ? undefined : new TextDecoder().decode(content);
const files = (entries: Record<string, string | Uint8Array>, executable: ReadonlyArray<string> = []): ItemFiles =>
  new Map(Object.entries(entries).map(([path, content]) =>
    [path, { content: content instanceof Uint8Array ? content : bytes(content), executable: executable.includes(path) }]));
const contents = (item: ItemFiles) => Object.fromEntries([...item].map(([path, file]) => [path, text(file.content)]));
const loads = () => true;

const base = "one\ntwo\nthree\nfour\nfive\n";

describe("merging a local change with the published version", () => {
  it("keeps both sides' changes to different lines", () => {
    expect(text(mergeText(bytes(base), bytes(base.replace("two", "mine")), bytes(base.replace("five", "theirs")))))
      .toBe("one\nmine\nthree\nfour\ntheirs\n");
  });

  it("keeps the machine's version when both sides add paths that cannot exist together", () => {
    const from = files({ "SKILL.md": base });
    for (const [mine, theirs] of [["notes", "notes/readme.md"], ["Notes.md", "notes.md"]] as const) {
      const edited = files({ "SKILL.md": base, [mine]: "mine" });
      const merged = mergeChange({ base: from, edited }, files({ "SKILL.md": base, [theirs]: "theirs" }), loads);
      expect(merged).toMatchObject({ state: "conflict", files: edited });
    }
  });

  it("refuses the same line changed twice, and accepts the same change made twice", () => {
    expect(mergeText(bytes(base), bytes(base.replace("two", "mine")), bytes(base.replace("two", "theirs")))).toBeUndefined();
    expect(text(mergeText(bytes(base), bytes(base.replace("two", "same")), bytes(base.replace("two", "same"))))).toBe(base.replace("two", "same"));
  });

  it("keeps CRLF endings, a byte order mark and a missing final newline", () => {
    const windows = "\uFEFFone\r\ntwo\r\nthree\r\nfour";
    expect(text(mergeText(bytes(windows), bytes(windows.replace("two", "mine")), bytes(windows.replace("four", "theirs")))))
      .toBe(text(bytes("\uFEFFone\r\nmine\r\nthree\r\ntheirs")));
  });

  it("takes the side that changed, file by file, including added and deleted files", () => {
    const change = { base: files({ a: "a", b: "b", c: "c" }), edited: files({ a: "mine", b: "b", mine: "new" }) };
    const merged = mergeChange(change, files({ a: "a", b: "theirs", c: "c", theirs: "new" }), loads);
    expect(merged.state).toBe("merged");
    expect(contents(merged.files)).toEqual({ a: "mine", b: "theirs", mine: "new", theirs: "new" });
  });

  it("keeps the whole edited item when one file has no safe result", () => {
    const image = (value: number) => new Uint8Array([0xff, 0xfe, value]);
    const original = { "SKILL.md": base, "logo.png": image(1) };
    const edited = files({ "SKILL.md": base.replace("two", "mine"), "logo.png": image(2) });
    const change = { base: files(original), edited };
    // The text alone would merge, but a skill half in each version may not work.
    expect(mergeChange(change, files({ "SKILL.md": base.replace("five", "theirs"), "logo.png": image(3) }), loads))
      .toEqual({ state: "conflict", files: edited, paths: ["logo.png"] });
    // Only one side changed the image here, so there is nothing to settle.
    expect(mergeChange(change, files({ "SKILL.md": base.replace("five", "theirs"), "logo.png": image(1) }), loads).state).toBe("merged");
  });

  it("does not guess when one side deletes what the other changed", () => {
    const change = { base: files({ a: "a", b: "b" }), edited: files({ a: "mine", b: "b" }) };
    expect(mergeChange(change, files({ b: "b" }), loads)).toMatchObject({ state: "conflict", paths: ["a"] });
    expect(mergeChange(change, files({}), loads)).toMatchObject({ state: "conflict", files: change.edited });
  });

  it("keeps the edited item when the merged one would not load", () => {
    const change = { base: files({ a: base }), edited: files({ a: base.replace("two", "mine") }) };
    expect(mergeChange(change, files({ a: base.replace("five", "theirs") }), () => false)).toMatchObject({ state: "conflict", files: change.edited, paths: ["a"] });
  });

  it("notices when the Source has published the same change", () => {
    const change = { base: files({ a: base }), edited: files({ a: base.replace("two", "mine") }) };
    expect(mergeChange(change, files({ a: base.replace("two", "mine").replace("five", "theirs") }), loads).state).toBe("landed");
  });

  it("follows whichever side changed the execute permission", () => {
    const change = { base: files({ run: base }), edited: files({ run: base.replace("two", "mine") }, ["run"]) };
    const merged = mergeChange(change, files({ run: base.replace("five", "theirs") }), loads);
    expect(merged.files.get("run")?.executable).toBe(true);
  });
});

describe("moving an edit of rendered instructions back to the text it came from", () => {
  const texts = { published: "\n# Rules\n\nBe brief.\n\n", local: "Mine.\n" };
  const rendered = "# Rules\n\nBe brief.\n\nMine.\n\n## Generated\n\nDo not edit.\n";
  const edit = (from: string, to: string, proven = true) => instructionEdit(rendered, rendered.replace(from, to), texts, proven);

  it("finds the text an edit belongs to", () => {
    expect(edit("Be brief.", "Be very brief.")).toEqual({ published: "\n# Rules\n\nBe very brief.\n\n", local: "Mine.\n", added: [] });
    expect(edit("Mine.", "Mine, edited.")).toEqual({ ...texts, local: "Mine, edited.\n", added: [] });
    expect(edit("Be brief.\n", "Be brief.\nBe kind.\n")).toEqual({ ...texts, added: ["Be kind.\n"] });
    expect(instructionEdit(rendered, `${rendered}\nNote`, texts, true)).toEqual({ ...texts, added: ["Note"] });
  });

  it("refuses an edit to generated text", () => {
    expect(edit("Do not edit.", "Edited.")).toBeUndefined();
    expect(edit("## Generated\n\nDo not edit.\n", "")).toBeUndefined();
  });

  it("does not touch this machine's text when the starting point is unknown", () => {
    expect(edit("Mine.", "Older.", false)).toBeUndefined();
    expect(edit("Be brief.", "Be very brief.", false)).toMatchObject({ published: "\n# Rules\n\nBe very brief.\n\n" });
  });
});
