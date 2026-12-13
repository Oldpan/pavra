import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  DEFAULT_MOBILE_THEME_ID,
  flattenThemeColor,
  themeColorWithAlpha,
  themeColorWithContrast,
} from "../../lib/mobileTheme";

export interface PersonalChatTheme {
  readonly isDark: boolean;
  readonly foreground: string;
  readonly secondary: string;
  readonly surface: string;
  readonly header: string;
  readonly controlFill: string;
  readonly controlBorder: string;
  readonly assistantBubble: string;
  readonly assistantBubbleBorder: string;
  readonly assistantLinkColor: string;
  readonly userBubble: string;
  readonly userLinkColor: string;
  readonly composerSurface: string;
  readonly composerBorder: string;
  readonly reactionTray: string;
  readonly reactionPillBg: string;
  readonly reactionPillBorder: string;
  readonly reactionActiveBg: string;
  readonly reactionActiveBorder: string;
  readonly timestampColor: string;
}

export function usePersonalChatTheme(): PersonalChatTheme {
  const { themeAppearance, themeId, themeVariables: theme } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  const usesDefaultDark = isDark && themeId === DEFAULT_MOBILE_THEME_ID;
  const usesDefaultLight = !isDark && themeId === DEFAULT_MOBILE_THEME_ID;

  const surface = usesDefaultDark ? "#000000" : theme["--color-screen"];
  const controlFill = usesDefaultDark
    ? "#1c1c1e"
    : flattenThemeColor(theme["--color-grouped-card"], surface);
  const controlBorder = usesDefaultDark
    ? "rgba(255, 255, 255, 0.09)"
    : theme["--color-border-subtle"];
  const assistantBubble = usesDefaultDark
    ? "#1b1b1d"
    : flattenThemeColor(theme["--color-grouped-card"], surface);
  const assistantBubbleBorder = usesDefaultDark
    ? "rgba(255, 255, 255, 0.06)"
    : theme["--color-border-subtle"];
  const userBubble = usesDefaultDark
    ? "#2c2c30"
    : usesDefaultLight
      ? "#e4e6ec"
      : themeColorWithContrast(
          flattenThemeColor(theme["--color-user-bubble"], surface),
          assistantBubble,
          1.15,
        );
  const composerSurface = usesDefaultDark
    ? "#1b1b1d"
    : flattenThemeColor(theme["--color-composer-surface"], surface);
  const composerBorder = usesDefaultDark
    ? "rgba(255, 255, 255, 0.09)"
    : theme["--color-composer-border"];
  const reactionTray = usesDefaultDark
    ? "#222225"
    : flattenThemeColor(theme["--color-card"], surface);
  const reactionPillBg = usesDefaultDark ? "#1c1c1e" : controlFill;
  const reactionPillBorder = usesDefaultDark
    ? "rgba(255, 255, 255, 0.14)"
    : theme["--color-border"];

  return {
    isDark,
    foreground: theme["--color-foreground"],
    secondary: theme["--color-foreground-secondary"],
    surface,
    header: surface,
    controlFill,
    controlBorder,
    assistantBubble,
    assistantBubbleBorder,
    assistantLinkColor: themeColorWithContrast(theme["--color-md-link"], assistantBubble),
    userBubble,
    userLinkColor: themeColorWithContrast(theme["--color-md-link"], userBubble),
    composerSurface,
    composerBorder,
    reactionTray,
    reactionPillBg,
    reactionPillBorder,
    reactionActiveBg: themeColorWithAlpha(theme["--color-primary"], isDark ? 0.24 : 0.14),
    reactionActiveBorder: themeColorWithAlpha(theme["--color-primary"], isDark ? 0.55 : 0.4),
    timestampColor: theme["--color-foreground-muted"],
  };
}
