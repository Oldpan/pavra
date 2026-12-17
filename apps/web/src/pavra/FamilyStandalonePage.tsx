import { Link } from "@tanstack/react-router";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";

import { PavraMark } from "~/components/PavraMark";
import { Button } from "~/components/ui/button";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { FamilyMemberView } from "./FamilyMemberView";

export function FamilyStandalonePage() {
  const gt = useGT();
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <main className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-4 py-6 sm:px-6 sm:py-10">
        <div className="mx-auto grid w-full max-w-xl gap-6">
          <header className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <PavraMark aria-hidden className="size-5 shrink-0" />
              <div className="min-w-0">
                <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">
                  {gt`${{ app: PAVRA.name }} Family`}
                </h1>
                <p className="text-xs text-muted-foreground">
                  <T>Family identity and device access</T>
                </p>
              </div>
            </div>
            <Button size="xs" variant="ghost" render={<Link to="/" />}>
              <ArrowLeftIcon aria-hidden />
              <T context="verb, returns to the previous app screen">Back</T>
            </Button>
          </header>

          <FamilyMemberView />
        </div>
      </main>
    </div>
  );
}
