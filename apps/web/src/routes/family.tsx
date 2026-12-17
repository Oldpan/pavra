import { createFileRoute } from "@tanstack/react-router";
import { FamilyStandalonePage } from "../pavra/FamilyStandalonePage";

export const Route = createFileRoute("/family")({
  component: FamilyStandalonePage,
});
