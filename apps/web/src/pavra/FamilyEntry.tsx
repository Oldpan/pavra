import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { UsersIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useHasStoredFamilyLocation } from "./familyStorage";
import { FAMILY_PAGE_PATH } from "./familyRoutes";

export function FamilyEntry({
  placement,
  disabled = false,
}: {
  readonly placement: "welcome" | "empty" | "pair" | "home";
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const hasStoredFamily = useHasStoredFamilyLocation();
  const label = hasStoredFamily ? gt`Open family profile` : gt`Join a family`;

  if (placement === "home" || placement === "empty") {
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        render={<Link to={FAMILY_PAGE_PATH} />}
      >
        <UsersIcon aria-hidden />
        {label}
      </Button>
    );
  }

  if (placement === "pair") {
    return (
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-background/55 px-3.5 py-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-xs font-medium text-foreground">
            <T>Have a family invitation?</T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>Join or reopen your family profile without pairing a T3 environment.</T>
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          render={<Link to={FAMILY_PAGE_PATH} />}
        >
          <UsersIcon aria-hidden className="size-4" />
          {label}
        </Button>
      </div>
    );
  }

  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/40 px-4 py-3">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <UsersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            <T>Family member</T>
          </p>
          <p className="text-xs text-muted-foreground">
            {hasStoredFamily ? (
              <T>Reopen your saved family profile without setting up local agents.</T>
            ) : (
              <T>Join with a one-time invitation key without pairing a T3 environment.</T>
            )}
          </p>
        </div>
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        render={<Link to={FAMILY_PAGE_PATH} />}
      >
        {label}
      </Button>
    </div>
  );
}
