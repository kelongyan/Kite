import { describe, expect, it } from "vitest";
import { parseReleaseNotes } from "./releaseNotes";

describe("parseReleaseNotes", () => {
  it("drops the duplicated document title and groups list items", () => {
    const blocks = parseReleaseNotes(
      [
        "# Kite v2.1.0",
        "",
        "## 本版亮点",
        "- 改进 **更新体验**",
        "- 修复 `Gitee` 下载",
        "",
        "## 平台说明",
        "Windows 提供官方安装包。",
      ].join("\n"),
    );

    expect(blocks).toEqual([
      { kind: "heading", text: "本版亮点" },
      { kind: "list", items: ["改进 更新体验", "修复 Gitee 下载"] },
      { kind: "heading", text: "平台说明" },
      { kind: "paragraph", text: "Windows 提供官方安装包。" },
    ]);
  });

  it("returns no blocks for empty release notes", () => {
    expect(parseReleaseNotes(" \n\n")).toEqual([]);
  });
});
