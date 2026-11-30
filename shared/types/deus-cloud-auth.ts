export interface DeusCloudSessionStatus {
  signedIn: boolean;
  accountId: string | null;
  expiresAt: string | null;
  tokenType: "Bearer" | null;
  cloudUrl: string;
  /** Human identity from deus-cloud /me; absent when that lookup failed. */
  accountName?: string | null;
  accountEmail?: string | null;
  /** This device holds a minted agnt platform key in at least one organization (D1 handshake). */
  hasPlatformKey: boolean;
  /** The organizations this device holds a usable key for, the default one first. */
  platformOrgIds?: string[];
  /**
   * Credentials exist on disk but the OS keyring cannot decrypt them right
   * now. Without this the UI shows a bare "not connected" for a transient
   * Linux keyring lock and sends the user off to re-mint tokens they still
   * hold — the condition needs a name, not just a false.
   */
  vaultLocked?: boolean;
  /**
   * Why this device has no platform key despite being signed in. Provisioning
   * runs AFTER login resolves, so its failure cannot ride the login result —
   * without this the user sees "signed in" plus a cloud lane that silently
   * does nothing, and Settings tells them to sign in when they already are.
   */
  platformKeyError?: string | null;
}

export interface DeusCloudAuthResult {
  success: boolean;
  session: DeusCloudSessionStatus;
  error?: string;
  cancelled?: boolean;
}
