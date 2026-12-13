import { act, render, type Screen } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import { AttachmentImage } from "./AttachmentImage";
import { decodeImagePreview } from "../files/decodeImagePreview";

vi.mock("../files/decodeImagePreview", () => ({
  decodeImagePreview: vi.fn(),
}));

const revokeUrl = vi.fn();
const bitmap = new Blob(["png"], { type: "image/png" });
const origin = pavraRelayOrigin("wss://relay.example", new Uint8Array(32).fill(7));
const asset = origin + "/api/assets/test.sig/photo.png";

it("shares a decrypted image between the thumbnail and preview until both unmount", async () => {
  const response = Promise.withResolvers<Response>();
  using fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(response.promise);
  using revoke = vi.spyOn(URL, "revokeObjectURL");
  const photo = <AttachmentImage src={asset} name="photo.png" />;
  await using screen = await render(
    <>
      {photo}
      {photo}
    </>,
  );
  expect(image(screen).hasAttribute("src")).toBe(false);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    asset,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  response.resolve(new Response(bitmap));
  await expect.poll(() => image(screen).src).toMatch(/^blob:/);
  const src = image(screen).src;
  expect(screen.container.querySelectorAll("img")[1]?.src).toBe(src);
  await screen.rerender(<>{photo}</>);
  expect(image(screen).src).toBe(src);
  expect(revoke).not.toHaveBeenCalledWith(src);
  await screen.rerender(<AttachmentImage src="data:image/png;base64,AA==" name="other.png" />);
  expect(image(screen).src).toBe("data:image/png;base64,AA==");
  await expect.poll(() => revoke.mock.calls.some(([url]) => url === src)).toBe(true);
});

it("aborts a replaced relay image and never gives a malformed address to the browser", async () => {
  const response = Promise.withResolvers<Response>();
  using fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(response.promise);
  await using screen = await render(<AttachmentImage src={asset} name="photo.png" />);
  const signal = fetch.mock.calls[0]?.[1]?.signal;
  await screen.rerender(
    <AttachmentImage src="https://bad.pavra.invalid/api/assets/x/y" name="bad" />,
  );
  await expect.poll(() => signal?.aborted).toBe(true);
  expect(image(screen).src).toBe("data:,");
  await screen.rerender(<AttachmentImage src={origin + "/oauth/token"} name="bad" />);
  expect(image(screen).src).toBe("data:,");
  expect(fetch).toHaveBeenCalledOnce();
  response.resolve(new Response(bitmap));
  await act(() => response.promise);
  expect(image(screen).src).toBe("data:,");
});

it("keeps SVG opaque and rejects active documents masquerading as images", async () => {
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }))
    .mockResolvedValueOnce(new Response("<script/>", { headers: { "Content-Type": "text/html" } }));
  await using screen = await render(<AttachmentImage src={asset + "#part"} name="a.svg" />);
  await expect.poll(() => image(screen).src).toMatch(/^data:image\/svg\+xml;base64,.*#part$/);
  await screen.rerender(<AttachmentImage src={asset + "?revision=2"} name="b.png" />);
  await expect.poll(() => image(screen).src).toBe("data:,");
});

function setup() {
  revokeUrl.mockReset();
  vi.mocked(decodeImagePreview).mockReset().mockResolvedValue(bitmap);
}

function image(screen: Screen) {
  const img = screen.container.querySelector("img");
  expect(img).not.toBeNull();
  return img!;
}

// Stands in for the browser failing to decode the current source.
async function failDecode(screen: Screen) {
  const img = image(screen);
  await act(() => {
    img.dispatchEvent(new Event("error"));
  });
  await act(() => vi.dynamicImportSettled());
  return img;
}

it.each([
  { name: "photo.HEIC", mimeType: undefined, heif: true },
  { name: "scan.TIFF", mimeType: undefined, heif: false },
])(
  "converts $name after native decoding fails and releases its preview",
  async ({ name, mimeType, heif }) => {
    setup();
    using _createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:jpeg");
    using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeUrl);
    await using screen = await render(
      <AttachmentImage src="https://environment.test/photo" name={name} mimeType={mimeType} />,
    );
    expect(decodeImagePreview).not.toHaveBeenCalled();
    await failDecode(screen);
    expect(image(screen).getAttribute("src")).toBe("blob:jpeg");
    expect(decodeImagePreview).toHaveBeenCalledWith(
      "https://environment.test/photo",
      heif,
      expect.any(AbortSignal),
      false,
    );
    await screen.unmount();
    expect(revokeUrl).toHaveBeenCalledWith("blob:jpeg");
  },
);
