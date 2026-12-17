import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";

import {
  HostedPairingRouteSurface,
  PairingPendingSurface,
  PairingRouteSurface,
} from "../components/auth/PairingRouteSurface";
import { FAMILY_PAGE_PATH, hasAddEnvironmentQueryParam } from "../pavra/familyRoutes";
import { readStoredFamilyLocation } from "../pavra/familyStorage";

export const Route = createFileRoute("/pair")({
  beforeLoad: async ({ context, location }) => {
    const { authGateState } = context;
    if (authGateState.status === "hosted-pairing") {
      return {
        authGateState,
      };
    }

    const addingEnvironment =
      hasAddEnvironmentQueryParam(location.searchStr) ||
      hasAddEnvironmentQueryParam(location.search);
    if (
      authGateState.status !== "authenticated" &&
      !addingEnvironment &&
      readStoredFamilyLocation() !== null
    ) {
      throw redirect({ to: FAMILY_PAGE_PATH, replace: true });
    }

    if (authGateState.status === "hosted-static" && addingEnvironment) {
      throw redirect({ to: "/settings/connections", replace: true });
    }

    if (
      authGateState.status === "authenticated" ||
      authGateState.status === "hosted-static" ||
      authGateState.status === "guest" ||
      authGateState.status === "family"
    ) {
      throw redirect({ to: "/", replace: true });
    }
    return {
      authGateState,
    };
  },
  component: PairRouteView,
  pendingComponent: PairRoutePendingView,
});

function PairRouteView() {
  const router = useRouter();
  const { authGateState } = Route.useRouteContext();

  if (!authGateState) {
    return null;
  }

  if (authGateState.status === "hosted-pairing") {
    return <HostedPairingRouteSurface />;
  }

  return (
    <PairingRouteSurface
      auth={authGateState.auth}
      onAuthenticated={() => {
        // Recreate the connection so WebSocket and cached scopes use the new pairing cookie.
        router.history.replace("/");
        router.history.flush();
        window.location.reload();
      }}
      {...(authGateState.errorMessage ? { initialErrorMessage: authGateState.errorMessage } : {})}
    />
  );
}

function PairRoutePendingView() {
  return <PairingPendingSurface />;
}
