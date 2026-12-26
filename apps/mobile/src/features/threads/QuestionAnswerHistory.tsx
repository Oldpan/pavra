import { isPavraVirtualUrl } from "@t3tools/client-runtime/pavra";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { Image } from "expo-image";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { getQuestionAnswerHistory } from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { assetImageCacheKey, assetImageSource } from "../../lib/assetImageSource";
import { usePavraMediaUri } from "../../lib/usePavraMediaUri";
import { useAssetUrl } from "../../state/assets";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useAssetUrl(props.environmentId, resource);
  const resolved = usePavraMediaUri(props.attachment.type === "image" ? url : null, {
    cacheKey: assetImageCacheKey(props.environmentId, resource),
    mimeType: props.attachment.mimeType,
  });
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const shareController = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight Pavra attachment share when the row unmounts
  useEffect(() => () => shareController.current?.abort(), []);
  return (
    <>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={props.attachment.name}
        disabled={!url}
        onPress={() => {
          if (!url) return;
          if (!isPavraVirtualUrl(url)) {
            void tryOpenExternalUrl(url);
            return;
          }
          if (props.attachment.type === "image") {
            setPreview({
              kind: "image",
              name: props.attachment.name,
              mimeType: props.attachment.mimeType,
              environmentId: props.environmentId,
              resource,
            });
            return;
          }
          shareController.current?.abort();
          const controller = new AbortController();
          shareController.current = controller;
          void downloadAndShareAttachment({
            url,
            attachment: { name: props.attachment.name, mimeType: props.attachment.mimeType },
            signal: controller.signal,
          }).catch(() => undefined);
        }}
        className="gap-1"
      >
        {props.attachment.type === "image" && resolved.uri ? (
          <Image
            source={
              resolved.isPavra
                ? { uri: resolved.uri }
                : assetImageSource(props.environmentId, resource, resolved.uri)
            }
            cachePolicy={resolved.isPavra ? "memory" : "memory-disk"}
            style={{ width: 160, height: 96 }}
            contentFit="contain"
          />
        ) : null}
        <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
      </Pressable>
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  return (
    <View className="ms-8 gap-2 pt-1.5">
      {props.entries.map(({ id, question, text, attachments }) => (
        <View key={id} className="gap-1">
          {question ? <Text className="text-sm text-foreground-muted">{question}</Text> : null}
          {text ? <Text className="ms-3 text-sm text-foreground">{text}</Text> : null}
          {attachments.map((attachment) => (
            <AnswerFile
              key={attachment.id}
              environmentId={props.environmentId}
              attachment={attachment}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
