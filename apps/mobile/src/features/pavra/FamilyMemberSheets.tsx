import { parseFamilyCode } from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_AVATARS,
  PAVRA_FAMILY_NAME_MAX,
  type PavraFamilyAvatar,
} from "@t3tools/contracts/pavraFamily";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { familyNameErrorMessage, validateFamilyName } from "./family.logic";
import { FamilyQrScanner } from "./FamilyQrScanner";

export function FamilyAvatarPicker(props: {
  readonly value: PavraFamilyAvatar;
  readonly disabled?: boolean;
  readonly onChange: (next: PavraFamilyAvatar) => void;
}) {
  const gt = useGT();
  return (
    <View className="gap-2">
      <View className="flex-row items-center justify-between gap-2">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          <T>Avatar (optional)</T>
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt({ context: "avatar choice, no emoji" })`No avatar`}
          accessibilityState={{ selected: props.value === null, disabled: Boolean(props.disabled) }}
          disabled={props.disabled}
          onPress={() => props.onChange(null)}
          className={cn(
            "h-11 min-w-14 items-center justify-center rounded-2xl border px-3 active:opacity-70",
            props.value === null ? "border-primary bg-primary" : "border-border bg-grouped-card",
            props.disabled && "opacity-45",
          )}
        >
          <Text
            textRole="footnote"
            className={cn(
              "font-t3-medium",
              props.value === null ? "text-primary-foreground" : "text-foreground-muted",
            )}
          >
            {gt({ context: "avatar choice, no emoji" })`None`}
          </Text>
        </Pressable>
      </View>
      <View className="flex-row gap-1">
        {PAVRA_FAMILY_AVATARS.map((emoji) => {
          const selected = props.value === emoji;
          return (
            <Pressable
              key={emoji}
              accessibilityRole="button"
              accessibilityLabel={gt`Choose avatar ${{ emoji }}`}
              accessibilityState={{ selected, disabled: Boolean(props.disabled) }}
              disabled={props.disabled}
              onPress={() => props.onChange(emoji)}
              className={cn(
                "h-[44px] flex-1 items-center justify-center rounded-2xl border active:opacity-70",
                selected ? "border-primary bg-primary/15" : "border-border bg-grouped-card",
                props.disabled && "opacity-45",
              )}
            >
              <Text style={{ fontSize: 22 }}>{emoji}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function FamilyEditProfileSheet(props: {
  readonly initialName: string;
  readonly initialAvatar: PavraFamilyAvatar;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onSave: (profile: {
    readonly name: string;
    readonly avatar: PavraFamilyAvatar;
  }) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [name, setName] = useState(props.initialName);
  const [avatar, setAvatar] = useState<PavraFamilyAvatar>(props.initialAvatar);
  const [localError, setLocalError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async close callback if the sheet unmounted while saving.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const validation = validateFamilyName(name);
  const unchanged =
    validation.ok && validation.value === props.initialName && avatar === props.initialAvatar;

  const handleSave = async () => {
    Keyboard.dismiss();
    const checked = validateFamilyName(name);
    if (!checked.ok) {
      setLocalError(familyNameErrorMessage(checked.reason, m));
      return;
    }
    setLocalError(null);
    const saved = await props.onSave({ name: checked.value, avatar });
    if (saved && mountedRef.current) props.onClose();
  };

  const displayError = localError ?? props.error;

  return (
    <Sheet
      title={gt`Edit profile`}
      dismissDisabled={props.busy}
      onClose={props.onClose}
      androidInitiallyExpanded
    >
      <SheetScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 16 }}
      >
        <View className="gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            <T>Nickname</T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Nickname`}
            placeholder={gt`Your name in this family`}
            maxLength={PAVRA_FAMILY_NAME_MAX}
            returnKeyType="done"
            editable={!props.busy}
            value={name}
            onChangeText={(next) => {
              setName(next);
              setLocalError(null);
            }}
            onSubmitEditing={() => void handleSave()}
          />
        </View>

        <FamilyAvatarPicker
          value={avatar}
          disabled={props.busy}
          onChange={(next) => {
            setAvatar(next);
            setLocalError(null);
          }}
        />

        {displayError ? (
          <Notice tone="danger" icon="exclamationmark.triangle" message={displayError} />
        ) : null}

        <Button
          fullWidth
          tone="primary"
          label={gt`Save profile`}
          loading={props.busy}
          disabled={props.busy || unchanged || !validation.ok}
          onPress={() => void handleSave()}
        />
      </SheetScrollView>
    </Sheet>
  );
}

export function FamilyConfirmDeviceSheet(props: {
  readonly active: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onConfirm: (code: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [codeInput, setCodeInput] = useState("");
  const [scanError, setScanError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async close callback if the sheet unmounted while confirming.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const parsedCode = parseFamilyCode(codeInput);

  const submitCode = async (code: string) => {
    Keyboard.dismiss();
    setScanError(null);
    const confirmed = await props.onConfirm(code);
    if (confirmed && mountedRef.current) props.onClose();
  };

  const handleQrData = (raw: string): boolean => {
    const code = parseFamilyCode(raw);
    if (code === null) {
      setScanError(gt`Scan the 8-digit confirmation QR code shown on the new device.`);
      return false;
    }
    setCodeInput(code);
    setScanError(null);
    if (!props.busy) {
      void submitCode(code);
    }
    return true;
  };

  const displayError = scanError ?? props.error;

  return (
    <Sheet
      title={gt`Confirm new device`}
      dismissDisabled={props.busy}
      onClose={props.onClose}
      androidInitiallyExpanded
    >
      <SheetScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 16 }}
      >
        <FamilyQrScanner
          active={props.active && !props.busy}
          scanLabel={gt`Scan confirmation QR code`}
          hint={gt`Scan the confirmation QR code shown on the new device.`}
          onScanData={handleQrData}
        />

        <View className="gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            <T>Or enter the 8-digit code</T>
          </Text>
          <View className="flex-row items-center gap-2 rounded-2xl border border-input-border bg-input px-3.5">
            <SymbolView name="iphone" size={18} tintColorClassName="accent-icon-muted" />
            <AppTextInput
              accessibilityLabel={gt`8-digit confirmation code`}
              placeholder={gt`1234 5678`}
              keyboardType="number-pad"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={12}
              returnKeyType="done"
              editable={!props.busy}
              value={codeInput}
              onChangeText={(next) => {
                setCodeInput(next);
                setScanError(null);
              }}
              onSubmitEditing={() => {
                if (parsedCode !== null && !props.busy) {
                  void submitCode(parsedCode);
                }
              }}
              className="min-h-[48px] flex-1 border-0 bg-transparent px-0 font-mono text-base"
            />
          </View>
          <Text textRole="caption" className="px-1 text-foreground-muted">
            <T>Confirm only a device you just added with your own device invitation.</T>
          </Text>
        </View>

        {displayError ? (
          <Notice tone="danger" icon="exclamationmark.triangle" message={displayError} />
        ) : null}

        <Button
          fullWidth
          tone="primary"
          icon="checkmark.circle"
          label={gt({ context: "verb, confirm a new family device" })`Confirm device`}
          loading={props.busy}
          disabled={props.busy || parsedCode === null}
          onPress={() => {
            if (parsedCode !== null) void submitCode(parsedCode);
          }}
        />
      </SheetScrollView>
    </Sheet>
  );
}
