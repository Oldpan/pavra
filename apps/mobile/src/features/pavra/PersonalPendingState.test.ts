import { describe, expect, it } from "vite-plus/test";
import {
  derivePendingPhase,
  PERSONAL_PENDING_DIM_MS,
  PERSONAL_PENDING_LABEL_MS,
} from "./PersonalPendingState";

describe("PersonalPendingState", () => {
  it("stays crisp for 2.5s, dims until 5s, and reveals Still sending at 5s", () => {
    expect(derivePendingPhase(0)).toBe("fresh");
    expect(derivePendingPhase(PERSONAL_PENDING_DIM_MS - 1)).toBe("fresh");
    expect(derivePendingPhase(PERSONAL_PENDING_DIM_MS)).toBe("dimmed");
    expect(derivePendingPhase(PERSONAL_PENDING_LABEL_MS - 1)).toBe("dimmed");
    expect(derivePendingPhase(PERSONAL_PENDING_LABEL_MS)).toBe("stillSending");
    expect(derivePendingPhase(20_000)).toBe("stillSending");
  });
});
