import { createReviewPrompt } from "@t3tools/client-runtime/app-store";
import { PAVRA } from "@t3tools/shared/pavraIdentity";

import { t3Platform } from "../../platform/native.ts";
import {
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";

export const reviewPrompt = createReviewPrompt({
  load: () =>
    appAtomRegistry.get(preferencesLoadedAtom) ? readPreferences().reviewPrompt : undefined,
  save: (history) => void savePreferences({ reviewPrompt: history }),
  requestReview: () => (PAVRA.updates ? t3Platform().requestReview() : Promise.resolve()),
});
