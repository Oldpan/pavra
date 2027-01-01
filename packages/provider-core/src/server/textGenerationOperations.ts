import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";

import type { ProviderTextGeneration } from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });
const FamilyReplyOutput = Schema.Struct({ reply: Schema.String });
const BackgroundTextOutput = Schema.Struct({ text: Schema.String });
const AssistantDigestOutput = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      index: Schema.Int,
      note: Schema.String,
      headline: Schema.String,
      update: Schema.String,
      idea: Schema.String,
      reason: Schema.String,
    }),
  ),
});

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';
const FAMILY_REPLY_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "reply" string containing your plain-text response. Do not include Markdown fences, extra keys, or tool requests.';
const BACKGROUND_TEXT_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "text" string containing your response payload. This response format overrides any output-format instructions above; serialize your JSON response as a string inside "text". Do not include Markdown fences, extra keys, or tool requests.';

export type Operation = keyof ProviderTextGeneration;
export type StandardOperation = Exclude<
  Operation,
  "generateFamilyReply" | "generateBackgroundText"
>;

export interface Request<S extends Schema.Top, O extends Operation = StandardOperation> {
  readonly operation: O;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
  /** Strictly isolated, tool-less, owner-config-free execution (no silent model fallback). */
  readonly isolatedTextOnly?: boolean | undefined;
}

export function isIsolatedTextOnlyOperation(
  request: Pick<Request<Schema.Top, Operation>, "operation" | "isolatedTextOnly">,
): boolean {
  return (
    request.isolatedTextOnly === true ||
    request.operation === "generateAssistantDigest" ||
    request.operation === "generateFamilyReply" ||
    request.operation === "generateBackgroundText"
  );
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner<O extends Operation = StandardOperation> = <S extends Schema.Top>(
  request: Request<S, O>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  <O extends Operation = StandardOperation>(provider: string, run: Runner<O>): Runner<O> =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top, Operation>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S, Operation>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

export interface FromRunnerOptions {
  readonly assistantDigest?: boolean;
  readonly familyReply?: boolean;
  readonly backgroundText?: boolean;
  readonly timesResponse?: boolean;
  /** The runner makes the model reply in `outputSchema`, so prompts need not ask for JSON. */
  readonly enforcesOutputSchema?: boolean;
}

export function fromRunner(
  name: string,
  runner: Runner<Operation>,
  options: FromRunnerOptions & ({ readonly familyReply: true } | { readonly backgroundText: true }),
): ProviderTextGeneration;
export function fromRunner(
  name: string,
  runner: Runner<StandardOperation>,
  options?: FromRunnerOptions & {
    readonly familyReply?: false | undefined;
    readonly backgroundText?: false | undefined;
  },
): ProviderTextGeneration;
export function fromRunner(
  name: string,
  runner: Runner<Operation> | Runner<StandardOperation>,
  options?: FromRunnerOptions,
): ProviderTextGeneration {
  const runAny = runner as Runner<Operation>;
  const run: Runner<Operation> = options?.timesResponse
    ? runAny
    : (request) => runAny(request).pipe(timeoutResponse(request));

  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
      ...("declined" in generated && generated.declined ? { declined: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  return {
    ...(options?.assistantDigest
      ? {
          generateAssistantDigest: (input) =>
            run({
              ...input,
              operation: "generateAssistantDigest",
              isolatedTextOnly: true,
              outputSchema: AssistantDigestOutput,
              responseTimeout: "60 seconds",
            }),
        }
      : {}),
    ...(options?.familyReply
      ? {
          generateFamilyReply: (input) =>
            run({
              ...input,
              operation: "generateFamilyReply",
              isolatedTextOnly: true,
              prompt: options.enforcesOutputSchema
                ? input.prompt
                : `${input.prompt}\n\n${FAMILY_REPLY_JSON_REPLY_INSTRUCTION}`,
              outputSchema: FamilyReplyOutput,
              responseTimeout: "60 seconds",
            }),
        }
      : {}),
    ...(options?.backgroundText
      ? {
          generateBackgroundText: (input) =>
            run({
              ...input,
              operation: "generateBackgroundText",
              isolatedTextOnly: true,
              prompt: options.enforcesOutputSchema
                ? input.prompt
                : `${input.prompt}\n\n${BACKGROUND_TEXT_JSON_REPLY_INSTRUCTION}`,
              outputSchema: BackgroundTextOutput,
              responseTimeout: "60 seconds",
            }),
        }
      : {}),
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateTranscriptionPostProcessing,
  } satisfies ProviderTextGeneration;
}
