import { expect, it } from "vite-plus/test";
import { checklistProgress, pageRows, togglePageRow } from "./spacePage.ts";

it("selects one adjacent option without changing blank lines, another group or the document's line endings", () => {
  const input =
    "# 去程\r\n  * (X) 高铁 \r\n - ( ) 飞机\r\n\r\n- (x) 周五\r\n- ( ) 周六\r\n- [ ] 订票\r\n- [X] 住宿";
  const changed = togglePageRow(input, 2);
  expect(changed).toBe(input.replace("(X) 高铁", "( ) 高铁").replace("( ) 飞机", "(x) 飞机"));
  expect(togglePageRow(changed, 2)).toBe(changed);
  expect(togglePageRow(input, 0)).toBe(input);
  expect(togglePageRow(input, -1)).toBe(input);
  expect(togglePageRow(input, 3)).toBe(input);
  expect(checklistProgress(pageRows(changed))).toEqual({ total: 2, done: 1 });
  expect(checklistProgress(pageRows(togglePageRow(changed, 6)))).toEqual({ total: 2, done: 2 });
});

it("never interprets a malformed item, embedded HTML, URL or nested inline marker as an action", () => {
  const input =
    "- [ ]\n- () 空\n- https://example.invalid\n<script> - (x) 1</script>\n - (x)\n述 - [ ] 2";
  expect(pageRows(input).every((row) => row.type === "text" || row.type === "bullet")).toBe(true);
  for (let index = 0; index < 7; index++) expect(togglePageRow(input, index)).toBe(input);
});
