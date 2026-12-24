// The app and coordinator interpret the same inert text. A control only updates
// its own marker. Pages cannot request resources, execute code or start tasks.
export type PageRow = {
  readonly index: number;
  readonly text: string;
  readonly checked: boolean;
} & (
  | { readonly type: "heading" | "text" | "check" | "bullet" }
  | { readonly type: "choice"; readonly group: number }
);

export interface PageSection {
  readonly id: string;
  readonly heading: string | null;
  readonly startRow: number;
  readonly endRow: number;
  readonly rows: readonly PageRow[];
  readonly snippet: string;
}

const check = /^(\s*[-*] +\[)([xX ])\] +(\S.*)$/u;
const choice = /^(\s*[-*] +\()([xX ])\) +(\S.*)$/u;

export function pageRows(content: string): readonly PageRow[] {
  const rows: PageRow[] = [];
  let group = -1;
  for (const [index, raw] of content.split(/\r?\n/u).entries()) {
    const line = raw.trim();
    const option = choice.exec(line);
    if (option) {
      if (group === -1) group = index;
      rows.push({ index, type: "choice", group, text: option[3]!, checked: option[2] !== " " });
      continue;
    }
    group = -1;
    if (!line) continue;
    const box = check.exec(line);
    if (box) {
      rows.push({ index, type: "check", text: box[3]!, checked: box[2] !== " " });
      continue;
    }
    const heading = /^#{1,3} +(.+)$/u.exec(line);
    const bullet = /^[-*] +(.+)$/u.exec(line);
    rows.push({
      index,
      type: heading ? "heading" : bullet ? "bullet" : "text",
      text: heading?.[1] ?? bullet?.[1] ?? line,
      checked: false,
    });
  }
  return rows;
}

export function checklistProgress(rows: readonly PageRow[]) {
  const boxes = rows.filter((row) => row.type === "check");
  return { total: boxes.length, done: boxes.filter((row) => row.checked).length };
}

export function togglePageRow(content: string, index: number) {
  const rows = pageRows(content);
  const target = rows.find((row) => row.index === index);
  if (!target || (target.type !== "check" && target.type !== "choice")) return content;
  const lines = content.split("\n");
  const mark = (row: PageRow, selected: boolean) => {
    if (row.checked === selected) return;
    const line = lines[row.index]!;
    const offset = (row.type === "choice" ? choice : check).exec(line.trimEnd())![1]!.length;
    lines[row.index] = line.slice(0, offset) + (selected ? "x" : " ") + line.slice(offset + 1);
  };
  if (target.type === "check") mark(target, !target.checked);
  else if (target.type === "choice") {
    for (const row of rows) {
      if (row.type === "choice" && row.group === target.group)
        mark(row, row.index === target.index);
    }
  }
  return lines.join("\n");
}

function sectionSnippet(rows: readonly PageRow[]): string {
  const parts: string[] = [];
  for (const row of rows) {
    if (row.type === "heading") continue;
    parts.push(row.text);
    if (parts.join(" · ").length >= 140) break;
  }
  const joined = parts.join(" · ").trim();
  if (joined.length <= 160) return joined;
  return `${joined.slice(0, 159).trimEnd()}…`;
}

// Group declarative rows into addressable sections for point-to-change editing.
// Headings start named sections; leading/headless rows group by checklist, choice, or text block.
export function pageSections(content: string): readonly PageSection[] {
  const rows = pageRows(content);
  if (rows.length === 0) return [];
  const sections: PageSection[] = [];
  let currentHeading: string | null = null;
  let currentRows: PageRow[] = [];
  let currentKind: "heading" | "check" | "choice" | "text" | null = null;

  const flush = () => {
    if (currentRows.length === 0) return;
    const startRow = currentRows[0]!.index;
    const endRow = currentRows.at(-1)!.index;
    sections.push({
      id: `section-${startRow}-${endRow}`,
      heading: currentHeading,
      startRow,
      endRow,
      rows: currentRows,
      snippet: sectionSnippet(currentRows),
    });
    currentHeading = null;
    currentRows = [];
    currentKind = null;
  };

  for (const row of rows) {
    if (row.type === "heading") {
      flush();
      currentHeading = row.text;
      currentRows = [row];
      currentKind = "heading";
      continue;
    }
    if (currentKind === "heading") {
      currentRows.push(row);
      continue;
    }
    const rowGroupKind = row.type === "check" ? "check" : row.type === "choice" ? "choice" : "text";
    if (
      currentKind !== null &&
      (currentKind !== rowGroupKind ||
        (row.type === "choice" &&
          currentRows.at(-1)?.type === "choice" &&
          (currentRows.at(-1) as Extract<PageRow, { type: "choice" }>).group !== row.group))
    ) {
      flush();
    }
    currentKind = rowGroupKind;
    currentRows.push(row);
  }
  flush();
  return sections;
}

export function buildSpaceSectionEditPrompt(input: {
  readonly spaceTitle: string;
  readonly section: Pick<PageSection, "heading" | "snippet">;
  readonly promptTemplate: {
    readonly withHeading: (spaceTitle: string, heading: string, snippet: string) => string;
    readonly withoutHeading: (spaceTitle: string, snippet: string) => string;
  };
}): string {
  const spaceTitle = input.spaceTitle.trim() || "Space";
  const snippet = input.section.snippet.trim();
  if (input.section.heading?.trim()) {
    return input.promptTemplate.withHeading(spaceTitle, input.section.heading.trim(), snippet);
  }
  return input.promptTemplate.withoutHeading(spaceTitle, snippet);
}
