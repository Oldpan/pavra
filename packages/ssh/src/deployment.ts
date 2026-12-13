import { PAVRA } from "@t3tools/shared/pavraIdentity";
import * as Context from "effect/Context";

// The desktop has no SSH deployment option. Isolated launcher fixtures supply their own policy.
export const deploymentEnabled = Context.Reference<boolean>("@t3tools/ssh/deploymentEnabled", {
  defaultValue: () => PAVRA.sshBootstrap,
});
