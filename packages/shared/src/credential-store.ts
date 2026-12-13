/** Where a profile keeps its Jira token, as setup and Preferences show it. Mirrors apps/server/src/credentials.ts. */
export type CredentialStoreKind = "keychain" | "file";

export type CredentialStoreInfo = {
  credentialStore: CredentialStoreKind;
  recommendedStore: CredentialStoreKind;
  keychainAvailable: boolean;
  keychainPromptsOnUpdate: boolean;
  tokenFromEnvironment: boolean;
  /** The token is in the keychain, but a plain-text record from before is still on disk (its removal failed). */
  plaintextCopy?: string;
};

export const CREDENTIAL_STORE_LABEL: Record<CredentialStoreKind, string> = {
  keychain: "System keychain",
  file: "Private file",
};

/** Reads the store fields of a server payload, falling back to the file every older server used. */
export function credentialStoreInfoOf(value: Partial<CredentialStoreInfo> | null | undefined): CredentialStoreInfo {
  const kind = (v: unknown): CredentialStoreKind | undefined => (v === "keychain" || v === "file" ? v : undefined);
  const keychainAvailable = value?.keychainAvailable === true;
  const pick = (v: unknown) => {
    const found = kind(v) ?? "file";
    return found === "keychain" && !keychainAvailable ? "file" : found;
  };
  return {
    credentialStore: pick(value?.credentialStore),
    recommendedStore: pick(value?.recommendedStore),
    keychainAvailable,
    keychainPromptsOnUpdate: value?.keychainPromptsOnUpdate === true,
    tokenFromEnvironment: value?.tokenFromEnvironment === true,
    ...(typeof value?.plaintextCopy === "string" && value.plaintextCopy ? { plaintextCopy: value.plaintextCopy } : {}),
  };
}

/** The one-line consequence of a choice, shown under the setting. */
export function credentialStoreDescription(kind: CredentialStoreKind, info: Pick<CredentialStoreInfo, "keychainPromptsOnUpdate">): string {
  if (kind === "keychain") {
    return info.keychainPromptsOnUpdate
      ? "Encrypted by your system keychain. macOS asks for your login password after each Lira update."
      : "Encrypted by your system keychain.";
  }
  return "Plain text in a file only your user account can read.";
}

export function credentialStoreOptions(info: Pick<CredentialStoreInfo, "keychainAvailable">): { value: CredentialStoreKind; name: string }[] {
  return (info.keychainAvailable ? (["keychain", "file"] as const) : (["file"] as const)).map((value) => ({
    value,
    name: CREDENTIAL_STORE_LABEL[value],
  }));
}
