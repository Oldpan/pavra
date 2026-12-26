import {
  PAVRA_FAMILY_MENTIONS_MAX,
  PavraFamilyChatMemberCommand,
  PavraFamilyMentionInput,
  type PavraFamilyMention,
  type PavraFamilyMentionCandidate,
  type PavraFamilyMentionTarget,
} from "@t3tools/contracts/pavraFamilyChat";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFamilyMentionInputs,
  detectFamilyMentionTrigger,
  filterFamilyMentionCandidates,
  insertFamilyMention,
  reconcileFamilyMentionsOnTextChange,
  removeFamilyMention,
  splitPlainTextMentions,
  type FamilyComposerMention,
} from "./familyMentions.ts";

const STRICT = { onExcessProperty: "error" } as const;
const decodeMentionInput = Schema.decodeUnknownExit(PavraFamilyMentionInput);
const decodeMemberCommand = Schema.decodeUnknownExit(PavraFamilyChatMemberCommand);

const ROOM_ID = "11111111-1111-4111-8111-000000000001";
const CLIENT_MSG_ID = "11111111-1111-4111-8111-000000000002";
const MEMBER_ALICE = "11111111-1111-4111-8111-000000000010";
const MEMBER_BOB = "11111111-1111-4111-8111-000000000011";
const MACHINE_MAC = "a".repeat(64);

const TARGET_PAVRA: PavraFamilyMentionTarget = { kind: "pavra", targetId: "pavra" };
const TARGET_OWNER: PavraFamilyMentionTarget = { kind: "human", actorId: "owner" };
const TARGET_ALICE: PavraFamilyMentionTarget = { kind: "human", actorId: MEMBER_ALICE };
const TARGET_BOB: PavraFamilyMentionTarget = { kind: "human", actorId: MEMBER_BOB };
const TARGET_MACHINE: PavraFamilyMentionTarget = { kind: "machine", machineId: MACHINE_MAC };

const CANDIDATES: readonly PavraFamilyMentionCandidate[] = [
  { target: TARGET_PAVRA, label: "Pavra", avatar: null, invocable: true },
  { target: TARGET_OWNER, label: "妈妈", avatar: "🌻", invocable: false },
  { target: TARGET_ALICE, label: "Alice", avatar: "🐱", invocable: false },
  { target: TARGET_BOB, label: "Bob", avatar: "🦊", invocable: false },
];

describe("detectFamilyMentionTrigger", () => {
  it("detects valid @ triggers at start, after whitespace, and after CJK punctuation", () => {
    expect(detectFamilyMentionTrigger("@", 1)).toEqual({ query: "", rangeStart: 0, rangeEnd: 1 });
    expect(detectFamilyMentionTrigger("@Pav", 4)).toEqual({
      query: "Pav",
      rangeStart: 0,
      rangeEnd: 4,
    });
    expect(detectFamilyMentionTrigger("hello @Ali", 10)).toEqual({
      query: "Ali",
      rangeStart: 6,
      rangeEnd: 10,
    });
    expect(detectFamilyMentionTrigger("你好，@妈", 5)).toEqual({
      query: "妈",
      rangeStart: 3,
      rangeEnd: 5,
    });
    expect(detectFamilyMentionTrigger("line 1\n@Pavra", 13)).toEqual({
      query: "Pavra",
      rangeStart: 7,
      rangeEnd: 13,
    });
  });

  it("strictly excludes emails, Unix/Windows paths, non-@ triggers, and markdown code spans", () => {
    const excluded: ReadonlyArray<readonly [string, number]> = [
      ["a@b", 3],
      ["alice@pavra.com", 11],
      ["foo/@bar", 8],
      ["packages/@scope/pkg", 15],
      ["@scope/pkg", 10],
      ["C:\\@bar", 7],
      ["C:\\Users\\@Pavra", 15],
      ["foo-bar@Pavra", 13],
      ["@@Pavra", 7],
      ["/plan", 5],
      ["#123", 4],
      ["$skill", 6],
      ["`@Pavra`", 7],
      ["run `echo @Pav` now", 14],
      ["run `echo @Pav", 14],
      ["```\n@Pavra", 10],
      ["```\n@Pavra\n```", 10],
      ["~~~ts\nconst x = '@Pavra'\n~~~", 22],
    ];
    for (const [text, cursor] of excluded) {
      expect(detectFamilyMentionTrigger(text, cursor), `text=${JSON.stringify(text)}`).toBeNull();
    }

    // Closed code span followed by whitespace allows a subsequent @ mention.
    expect(detectFamilyMentionTrigger("`code` @Pav", 11)).toEqual({
      query: "Pav",
      rangeStart: 7,
      rangeEnd: 11,
    });
  });

  it("does not re-trigger when cursor overlaps an already-tracked mention chip", () => {
    const existing: readonly FamilyComposerMention[] = [
      { target: TARGET_PAVRA, displayLabel: "Pavra", start: 0, end: 6 },
    ];
    expect(detectFamilyMentionTrigger("@Pavra hi", 6, existing)).toBeNull();
    expect(detectFamilyMentionTrigger("@Pavra @Al", 10, existing)).toEqual({
      query: "Al",
      rangeStart: 7,
      rangeEnd: 10,
    });
  });
});

describe("explicit mention chip lifecycle", () => {
  it("inserts @Label with trailing space, tracks spans, and shifts spans across edits", () => {
    const trigger = detectFamilyMentionTrigger("hi @Pa", 6)!;
    const inserted = insertFamilyMention({ text: "hi @Pa", mentions: [] }, trigger, CANDIDATES[0]!);
    expect(inserted.applied).toBe(true);
    if (!inserted.applied) return;

    expect(inserted.text).toBe("hi @Pavra ");
    expect(inserted.cursor).toBe(10);
    expect(inserted.mentions).toEqual([
      { target: TARGET_PAVRA, displayLabel: "Pavra", start: 3, end: 9 },
    ]);

    // Typing after the mention preserves it.
    const afterText = "hi @Pavra check the schedule";
    const afterMentions = reconcileFamilyMentionsOnTextChange(
      inserted.text,
      afterText,
      inserted.mentions,
    );
    expect(afterMentions).toEqual(inserted.mentions);

    // Prepending text shifts the mention span cleanly.
    const prependedText = "Hey! hi @Pavra check the schedule";
    const shifted = reconcileFamilyMentionsOnTextChange(afterText, prependedText, afterMentions);
    expect(shifted).toEqual([{ target: TARGET_PAVRA, displayLabel: "Pavra", start: 8, end: 14 }]);

    // Typing a second @ trigger before the first shifts the first mention, and selecting shifts it again.
    const typedBefore = "@Al Hey! hi @Pavra check the schedule";
    const mentionsBeforeSecond = reconcileFamilyMentionsOnTextChange(
      prependedText,
      typedBefore,
      shifted,
    );
    const secondTrigger = detectFamilyMentionTrigger(typedBefore, 3, mentionsBeforeSecond)!;
    const secondInserted = insertFamilyMention(
      { text: typedBefore, mentions: mentionsBeforeSecond },
      secondTrigger,
      CANDIDATES[2]!,
    );
    expect(secondInserted.applied).toBe(true);
    if (!secondInserted.applied) return;
    expect(secondInserted.text).toBe("@Alice  Hey! hi @Pavra check the schedule");
    expect(secondInserted.mentions).toEqual([
      { target: TARGET_ALICE, displayLabel: "Alice", start: 0, end: 6 },
      { target: TARGET_PAVRA, displayLabel: "Pavra", start: 16, end: 22 },
    ]);
  });

  it("drops chips on any edit inside, glued onto, prefixed into email/path, or wrapped in code", () => {
    const baseText = "hi @Pavra ok";
    const baseMentions: readonly FamilyComposerMention[] = [
      { target: TARGET_PAVRA, displayLabel: "Pavra", start: 3, end: 9 },
    ];

    const brokenEdits = [
      "hi @Pavr ok", // delete last char inside span
      "hi @PavXra ok", // insert inside span
      "hi Pavra ok", // delete '@'
      "hi @Pavraa ok", // glued alphanumeric suffix
      "hi alice@Pavra ok", // turned into email
      "hi foo/@Pavra ok", // turned into Unix path
      "hi C:\\@Pavra ok", // turned into Windows path
      "hi `@Pavra` ok", // wrapped in inline code
      "```\nhi @Pavra ok\n```", // wrapped in fenced code block
    ];

    for (const nextText of brokenEdits) {
      expect(
        reconcileFamilyMentionsOnTextChange(baseText, nextText, baseMentions),
        `nextText=${JSON.stringify(nextText)}`,
      ).toEqual([]);
    }

    // Punctuation directly after the chip keeps the chip intact.
    expect(
      reconcileFamilyMentionsOnTextChange("hi @Pavra", "hi @Pavra, please", baseMentions),
    ).toEqual(baseMentions);
  });

  it("never populates explicitMentions when typing or pasting raw @Pavra, emails, paths, quotes, or code", () => {
    const rawPayloads = [
      "@Pavra summarize everything",
      "Email me at test@Pavra.invalid",
      "Check packages/@Pavra/index.ts and C:\\@Pavra\\file.ts",
      "> @Pavra quoted message",
      "```\n@Pavra inside code\n```",
    ];
    for (const payload of rawPayloads) {
      const reconciled = reconcileFamilyMentionsOnTextChange("", payload, []);
      expect(reconciled).toEqual([]);
      expect(buildFamilyMentionInputs(payload, reconciled)).toEqual([]);
    }
  });

  it("enforces max 1 invocable AI target, deduplicates targets, caps total mentions, and omits displayLabel", () => {
    // 1. Insert @Pavra first.
    const first = insertFamilyMention(
      { text: "@P", mentions: [] },
      { query: "P", rangeStart: 0, rangeEnd: 2 },
      { target: TARGET_PAVRA, label: "Pavra" },
    );
    expect(first.applied).toBe(true);
    if (!first.applied) return;

    // Duplicate @Pavra is rejected.
    const dup = insertFamilyMention(
      { text: `${first.text}@P`, mentions: first.mentions },
      { query: "P", rangeStart: first.text.length, rangeEnd: first.text.length + 2 },
      { target: TARGET_PAVRA, label: "Pavra" },
    );
    expect(dup).toMatchObject({ applied: false, reason: "duplicate" });

    // Second invocable AI target (@machine) is rejected by default.
    const secondAi = insertFamilyMention(
      { text: `${first.text}@M`, mentions: first.mentions },
      { query: "M", rangeStart: first.text.length, rangeEnd: first.text.length + 2 },
      { target: TARGET_MACHINE, label: "Mac" },
    );
    expect(secondAi).toMatchObject({ applied: false, reason: "max-invocable" });

    // Optional replaceExistingInvocable swaps the AI target cleanly.
    const replacedAi = insertFamilyMention(
      { text: `${first.text}@M`, mentions: first.mentions },
      { query: "M", rangeStart: first.text.length, rangeEnd: first.text.length + 2 },
      { target: TARGET_MACHINE, label: "Mac" },
      { replaceExistingInvocable: true },
    );
    expect(replacedAi.applied).toBe(true);
    if (!replacedAi.applied) return;
    expect(replacedAi.replacedInvocableTarget).toEqual(TARGET_PAVRA);
    expect(replacedAi.mentions).toEqual([
      { target: TARGET_MACHINE, displayLabel: "Mac", start: 7, end: 11 },
    ]);

    // Human mention + Pavra mention builds strict PavraFamilyMentionInput[] without displayLabel.
    const withHuman = insertFamilyMention(
      { text: `${first.text}@A`, mentions: first.mentions },
      { query: "A", rangeStart: first.text.length, rangeEnd: first.text.length + 2 },
      CANDIDATES[2]!,
    );
    expect(withHuman.applied).toBe(true);
    if (!withHuman.applied) return;

    const inputs = buildFamilyMentionInputs(withHuman.text, withHuman.mentions);
    expect(inputs).toEqual([
      { target: TARGET_PAVRA, offset: 0, length: 6 },
      { target: TARGET_ALICE, offset: 7, length: 6 },
    ]);
    for (const item of inputs) {
      expect("displayLabel" in item).toBe(false);
      expect(Exit.isSuccess(decodeMentionInput(item, STRICT))).toBe(true);
    }
    expect(
      Exit.isSuccess(
        decodeMemberCommand(
          {
            command: "sendMessage",
            roomId: ROOM_ID,
            clientMessageId: CLIENT_MSG_ID,
            text: withHuman.text,
            mentions: inputs,
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Enforces PAVRA_FAMILY_MENTIONS_MAX and deduplication even if caller passes oversized array.
    let draftText = "";
    const manyMentions: Array<FamilyComposerMention> = [];
    for (let i = 0; i < PAVRA_FAMILY_MENTIONS_MAX + 2; i += 1) {
      const start = draftText.length;
      const label = `U${i}`;
      draftText += `@${label} `;
      manyMentions.push({
        target: {
          kind: "human",
          actorId: `11111111-1111-4111-8111-${String(100 + i).padStart(12, "0")}`,
        },
        displayLabel: label,
        start,
        end: start + 1 + label.length,
      });
    }
    expect(buildFamilyMentionInputs(draftText, manyMentions)).toHaveLength(
      PAVRA_FAMILY_MENTIONS_MAX,
    );

    // removeFamilyMention removes chip without/with text cleanly.
    const chipRemoved = removeFamilyMention(
      { text: withHuman.text, mentions: withHuman.mentions },
      TARGET_PAVRA,
    );
    expect(chipRemoved.text).toBe(withHuman.text);
    expect(chipRemoved.mentions).toEqual([
      { target: TARGET_ALICE, displayLabel: "Alice", start: 7, end: 13 },
    ]);

    const textRemoved = removeFamilyMention(
      { text: withHuman.text, mentions: withHuman.mentions },
      TARGET_PAVRA,
      { removeText: true },
    );
    expect(textRemoved.text).toBe("@Alice ");
    expect(textRemoved.mentions).toEqual([
      { target: TARGET_ALICE, displayLabel: "Alice", start: 0, end: 6 },
    ]);
  });

  it("filters mention candidates with prefix priority and case-insensitive matching", () => {
    expect(filterFamilyMentionCandidates(CANDIDATES, "")).toEqual(CANDIDATES);
    expect(filterFamilyMentionCandidates(CANDIDATES, "a").map((c) => c.label)).toEqual([
      "Alice",
      "Pavra",
    ]);
    expect(filterFamilyMentionCandidates(CANDIDATES, "妈").map((c) => c.label)).toEqual(["妈妈"]);
  });
});

describe("splitPlainTextMentions", () => {
  it("splits plain text safely by server-validated mention ranges with zero HTML interpretation", () => {
    const text = "<b>Hi</b> @Pavra and @妈妈 <script>alert(1)</script>";
    const pavraOffset = text.indexOf("@Pavra");
    const momOffset = text.indexOf("@妈妈");
    const serverMentions: readonly PavraFamilyMention[] = [
      // Deliberately unsorted plus one unpositioned and one overlapping/malformed entry.
      { target: TARGET_OWNER, displayLabel: "妈妈", offset: momOffset, length: 3 },
      { target: TARGET_PAVRA, displayLabel: "Pavra", offset: pavraOffset, length: 6 },
      { target: TARGET_BOB, displayLabel: "Bob" },
      { target: TARGET_ALICE, displayLabel: "Alice", offset: pavraOffset + 1, length: 4 },
    ];

    const segments = splitPlainTextMentions(text, serverMentions);
    expect(segments).toEqual([
      { kind: "text", text: "<b>Hi</b> " },
      {
        kind: "mention",
        text: "@Pavra",
        mention: { target: TARGET_PAVRA, displayLabel: "Pavra", offset: pavraOffset, length: 6 },
      },
      { kind: "text", text: " and " },
      {
        kind: "mention",
        text: "@妈妈",
        mention: { target: TARGET_OWNER, displayLabel: "妈妈", offset: momOffset, length: 3 },
      },
      { kind: "text", text: " <script>alert(1)</script>" },
    ]);
    expect(segments.map((segment) => segment.text).join("")).toBe(text);
    expect(splitPlainTextMentions("", serverMentions)).toEqual([]);
  });

  it("handles named worker mention targets, enforces max-1 invocable target with Pavra or another worker, and renders worker spans", () => {
    const TARGET_WORKER_1: PavraFamilyMentionTarget = { kind: "worker", workerId: "1".repeat(64) };
    const TARGET_WORKER_2: PavraFamilyMentionTarget = { kind: "worker", workerId: "2".repeat(64) };

    const trigger1 = detectFamilyMentionTrigger("请 @前", 4)!;
    const inserted = insertFamilyMention({ text: "请 @前", mentions: [] }, trigger1, {
      target: TARGET_WORKER_1,
      label: "前端",
    });
    expect(inserted.applied).toBe(true);
    if (!inserted.applied) return;
    expect(inserted.text).toBe("请 @前端 ");
    expect(buildFamilyMentionInputs(inserted.text, inserted.mentions)).toEqual([
      { target: TARGET_WORKER_1, offset: 2, length: 3 },
    ]);

    // Human mention can coexist with a worker mention.
    const withHumanTrigger = detectFamilyMentionTrigger(
      `${inserted.text}@妈`,
      inserted.text.length + 2,
      inserted.mentions,
    )!;
    const withHuman = insertFamilyMention(
      { text: `${inserted.text}@妈`, mentions: inserted.mentions },
      withHumanTrigger,
      { target: TARGET_OWNER, label: "妈妈" },
    );
    expect(withHuman.applied).toBe(true);
    if (!withHuman.applied) return;
    expect(buildFamilyMentionInputs(withHuman.text, withHuman.mentions)).toHaveLength(2);

    // Adding a second worker or @Pavra is blocked when replaceExistingInvocable is false.
    const secondTrigger = detectFamilyMentionTrigger(
      `${withHuman.text}@测`,
      withHuman.text.length + 2,
      withHuman.mentions,
    )!;
    const blockedWorker = insertFamilyMention(
      { text: `${withHuman.text}@测`, mentions: withHuman.mentions },
      secondTrigger,
      { target: TARGET_WORKER_2, label: "测试" },
    );
    expect(blockedWorker.applied).toBe(false);
    if (!blockedWorker.applied) expect(blockedWorker.reason).toBe("max-invocable");

    const blockedPavra = insertFamilyMention(
      { text: `${withHuman.text}@Pav`, mentions: withHuman.mentions },
      detectFamilyMentionTrigger(
        `${withHuman.text}@Pav`,
        withHuman.text.length + 4,
        withHuman.mentions,
      )!,
      { target: TARGET_PAVRA, label: "Pavra" },
    );
    expect(blockedPavra.applied).toBe(false);
    if (!blockedPavra.applied) expect(blockedPavra.reason).toBe("max-invocable");

    // Plain text mention splitting preserves worker mentions.
    const segments = splitPlainTextMentions("请 @前端 跑一下构建", [
      { target: TARGET_WORKER_1, displayLabel: "前端", offset: 2, length: 3 },
    ]);
    expect(segments).toEqual([
      { kind: "text", text: "请 " },
      {
        kind: "mention",
        text: "@前端",
        mention: { target: TARGET_WORKER_1, displayLabel: "前端", offset: 2, length: 3 },
      },
      { kind: "text", text: " 跑一下构建" },
    ]);
  });
});
