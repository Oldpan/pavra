import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { PavraJournalChange, PavraJournalItem } from "./pavraJournal.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("registers owner family-chat command and subscribe RPCs with all 6 coordinator owner scopes", () => {
    const commandRpc = WsRpcGroup.requests.get(WS_METHODS.pavraFamilyChatCommand);
    const subscribeRpc = WsRpcGroup.requests.get(WS_METHODS.pavraFamilyChatSubscribe);
    if (commandRpc === undefined || subscribeRpc === undefined) {
      throw new Error("pavra family chat RPCs are not registered");
    }

    const expectedScopes = [
      AuthAccessWriteScope,
      AuthAccessReadScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthFilesystemReadScope,
      AuthFilesystemWriteScope,
    ];
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pavraFamilyChatCommand]).toBe(AuthAccessWriteScope);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pavraFamilyChatSubscribe]).toBe(
      AuthAccessWriteScope,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.pavraFamilyChatCommand, undefined)).toEqual(
      expectedScopes,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.pavraFamilyChatSubscribe, undefined)).toEqual(
      expectedScopes,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.pavraFamilyChatCommand, undefined)).toEqual(
      clientRpcRequiredScopes(WS_METHODS.pavraFamilyAdmin, undefined),
    );

    const decodeCommand = Schema.decodeUnknownExit(commandRpc.payloadSchema);
    const decodeSubscribe = Schema.decodeUnknownExit(subscribeRpc.payloadSchema);
    const strict = { onExcessProperty: "error" } as const;

    expect(Exit.isSuccess(decodeCommand({ command: "sync" }, strict))).toBe(true);
    expect(Exit.isFailure(decodeCommand({ command: "sync", extra: true }, strict))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeCommand(
          {
            command: "setAssistantEnabled",
            roomId: "11111111-1111-4111-8111-111111111111",
            enabled: true,
          },
          strict,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeCommand(
          {
            command: "sendMessage",
            roomId: "11111111-1111-4111-8111-111111111111",
            clientMessageId: "22222222-2222-4222-8222-222222222222",
            text: "@Pavra hi",
            mentions: [
              {
                target: { kind: "pavra", targetId: "pavra" },
                displayLabel: "Spoof",
              },
            ],
          },
          strict,
        ),
      ),
    ).toBe(true);
    expect(RpcSchema.isStreamSchema(commandRpc.successSchema)).toBe(false);
    expect(RpcSchema.isStreamSchema(subscribeRpc.successSchema)).toBe(true);
    expect(Exit.isSuccess(decodeSubscribe({}, strict))).toBe(true);
    expect(Exit.isFailure(decodeSubscribe(null, strict))).toBe(true);
  });

  it("registers pavra.respondTaskRequest with AuthOrchestrationOperateScope", () => {
    const respondRpc = WsRpcGroup.requests.get(WS_METHODS.pavraRespondTaskRequest);
    if (respondRpc === undefined) {
      throw new Error("pavra.respondTaskRequest is not registered");
    }
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pavraRespondTaskRequest]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.pavraRespondTaskRequest, undefined)).toContain(
      AuthOrchestrationOperateScope,
    );
    const decodePayload = Schema.decodeUnknownExit(respondRpc.payloadSchema);
    expect(
      Exit.isSuccess(
        decodePayload({
          threadId: "pavra-assistant-main",
          taskId: "a".repeat(64),
          requestId: "req-1",
          decision: "approve",
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodePayload({ threadId: "pavra-assistant-main" }))).toBe(true);
  });

  it("registers Phase 2B goal bookkeeping RPCs with proper scopes and preserves v2.18.1 optional journal schemas", () => {
    const subRpc = WsRpcGroup.requests.get(WS_METHODS.pavraSubscribeGoalBookkeeping);
    const studyRpc = WsRpcGroup.requests.get(WS_METHODS.pavraStudyGoalNow);
    const decideRpc = WsRpcGroup.requests.get(WS_METHODS.pavraDecideGoalSuggestion);
    if (!subRpc || !studyRpc || !decideRpc) {
      throw new Error("Phase 2B goal bookkeeping RPCs are not registered");
    }

    expect(clientRpcRequiredScopes(WS_METHODS.pavraSubscribeGoalBookkeeping, undefined)).toContain(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pavraStudyGoalNow]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pavraDecideGoalSuggestion]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(RpcSchema.isStreamSchema(subRpc.successSchema)).toBe(true);
    expect(RpcSchema.isStreamSchema(studyRpc.successSchema)).toBe(false);
    expect(RpcSchema.isStreamSchema(decideRpc.successSchema)).toBe(false);

    const decodeStudy = Schema.decodeUnknownExit(studyRpc.payloadSchema);
    expect(
      Exit.isSuccess(
        decodeStudy({
          threadId: "pavra-assistant-main",
          goalId: "11111111-1111-4111-8111-111111111111",
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeStudy({ threadId: "pavra-assistant-main", goalId: "bad" }))).toBe(
      true,
    );

    const decodeDecide = Schema.decodeUnknownExit(decideRpc.payloadSchema);
    expect(
      Exit.isSuccess(
        decodeDecide({
          threadId: "pavra-assistant-main",
          goalId: "11111111-1111-4111-8111-111111111111",
          suggestionId: "b".repeat(64),
          decision: "accept",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeDecide({
          threadId: "pavra-assistant-main",
          goalId: "11111111-1111-4111-8111-111111111111",
          suggestionId: "b".repeat(64),
          decision: "invalid",
        }),
      ),
    ).toBe(true);

    // v2.18.1 journal item without Phase 2B fields decodes cleanly
    const decodeItem = Schema.decodeUnknownExit(PavraJournalItem);
    expect(
      Exit.isSuccess(
        decodeItem({
          id: "a".repeat(64),
          title: "Legacy item",
          detail: "Still works on v2.18.1",
          updatedAt: "2026-12-26T08:00:00.000Z",
          reason: "conversation",
          source: { kind: "message", threadId: "pavra-assistant-main", messageId: "m1" },
        }),
      ),
    ).toBe(true);

    // executeIdea journal change decodes cleanly
    const decodeChange = Schema.decodeUnknownExit(PavraJournalChange);
    expect(Exit.isSuccess(decodeChange({ action: "executeIdea", itemId: "a".repeat(64) }))).toBe(
      true,
    );
    expect(
      Exit.isSuccess(
        decodeChange({ action: "executeIdea", itemId: "a".repeat(64), target: "side_chat" }),
      ),
    ).toBe(true);
  });
});
