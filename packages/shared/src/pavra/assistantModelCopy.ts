import { mFallback, msg, type M } from "gt-i18n";

export function assistantModelDescription(
  state: {
    readonly supported: boolean;
    readonly canEdit: boolean;
    readonly unavailable: boolean;
    readonly hasModels: boolean;
  },
  resolve: M = mFallback,
) {
  if (!state.supported) return resolve(msg("Update the assistant host to choose a model."));
  if (!state.canEdit) return resolve(msg("Limited permissions"));
  if (state.unavailable) {
    return resolve(
      msg("The saved model is unavailable. Reconnect its account or choose another model."),
    );
  }
  if (!state.hasModels) return resolve(msg("Set up a provider on this host to choose a model."));
  return resolve(
    msg("Your assistant uses this choice on all your devices, starting with your next message."),
  );
}
