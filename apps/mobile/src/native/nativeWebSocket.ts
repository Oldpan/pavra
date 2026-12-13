import {
  createChunkedRandomBytes,
  defaultPavraRandomBytes,
  layerPavraWebSocketConstructor,
} from "@t3tools/client-runtime/pavra";
import type * as Layer from "effect/Layer";
import type * as Socket from "effect/socket/Socket";
import * as ExpoCrypto from "expo-crypto";

const mobilePavraRandomBytes = createChunkedRandomBytes(
  (size) =>
    typeof ExpoCrypto.getRandomBytes === "function"
      ? ExpoCrypto.getRandomBytes(size)
      : defaultPavraRandomBytes(size),
  1024,
);

export const layer: Layer.Layer<Socket.WebSocketConstructor> = layerPavraWebSocketConstructor({
  randomBytes: mobilePavraRandomBytes,
});
