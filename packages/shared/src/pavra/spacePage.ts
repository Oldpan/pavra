// The app and coordinator interpret the same inert text. A control only updates
// its own marker. Pages cannot request resources, execute code or start tasks.
type PageRow = {
  readonly index: number;
  readonly text: string;
  readonly checked: boolean;
} & (
  | { readonly type: "heading" | "text" | "check" | "bullet" }
  | { readonly type: "choice"; readonly group: number }
);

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
