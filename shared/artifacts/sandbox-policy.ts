export const ARTIFACT_FRAME_SANDBOX = "allow-scripts";

export interface ArtifactSandboxPolicy {
  csp: {
    connectDomains: readonly string[];
    scriptDomains: readonly string[];
    styleDomains: readonly string[];
    fontDomains: readonly string[];
  };
  permissions: {
    camera?: Record<string, never>;
    microphone?: Record<string, never>;
    geolocation?: Record<string, never>;
    clipboardWrite?: Record<string, never>;
  };
}

/**
 * Curated sandbox policy for artifacts:
 * - Allows ES modules from `https://esm.sh` (Mermaid, React, D3, charts, diffs)
 *   and Google Fonts so interactive artifacts look great with zero build step.
 * - Keeps `connect-src 'none'`, `frame-src 'none'`, `form-action 'none'`, and
 *   `base-uri 'none'` so artifacts cannot exfiltrate data or make network calls.
 */
export const ARTIFACT_SANDBOX_POLICY: ArtifactSandboxPolicy = {
  csp: {
    connectDomains: [],
    scriptDomains: ["https://esm.sh"],
    styleDomains: ["https://esm.sh", "https://fonts.googleapis.com"],
    fontDomains: ["https://fonts.gstatic.com"],
  },
  permissions: {},
};

/**
 * Strictly offline sandbox policy (no external scripts, stylesheets, or fonts)
 * used when previewing arbitrary untrusted `.html` files in the file browser.
 */
export const OFFLINE_ARTIFACT_SANDBOX_POLICY: ArtifactSandboxPolicy = {
  csp: {
    connectDomains: [],
    scriptDomains: [],
    styleDomains: [],
    fontDomains: [],
  },
  permissions: {},
};

const GRANTABLE_FEATURES: Record<keyof ArtifactSandboxPolicy["permissions"], string> = {
  camera: "camera",
  microphone: "microphone",
  geolocation: "geolocation",
  clipboardWrite: "clipboard-write",
};

const ALWAYS_DENIED_FEATURES = [
  "clipboard-read",
  "display-capture",
  "fullscreen",
  "hid",
  "idle-detection",
  "local-fonts",
  "midi",
  "payment",
  "publickey-credentials-get",
  "screen-wake-lock",
  "serial",
  "usb",
  "window-management",
  "xr-spatial-tracking",
] as const;

function sources(domains: readonly string[], prefix?: string): string {
  const parts = [prefix, ...domains].filter(Boolean);
  return parts.length === 0 ? "'none'" : parts.join(" ");
}

/** HTTP header CSP (includes `sandbox allow-scripts`, used on `deus-artifact://` and external share). */
export function artifactContentSecurityPolicy(
  policy: ArtifactSandboxPolicy = ARTIFACT_SANDBOX_POLICY,
  options?: { forMetaTag?: boolean }
): string {
  const { connectDomains, scriptDomains, styleDomains, fontDomains } = policy.csp;
  const directives = [
    "default-src 'none'",
    `script-src ${sources(scriptDomains, "'unsafe-inline' data:")}`,
    `style-src ${sources(styleDomains, "'unsafe-inline'")}`,
    `font-src ${sources(fontDomains, "data:")}`,
    "img-src data: blob:",
    "media-src data: blob:",
    `connect-src ${sources(connectDomains)}`,
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ];
  if (!options?.forMetaTag) {
    directives.push(`sandbox ${ARTIFACT_FRAME_SANDBOX}`);
  }
  return directives.join("; ");
}

export function artifactPermissionsPolicy(
  policy: ArtifactSandboxPolicy = ARTIFACT_SANDBOX_POLICY
): string {
  const denied = Object.entries(GRANTABLE_FEATURES)
    .filter(([permission]) => !Object.hasOwn(policy.permissions, permission))
    .map(([, feature]) => feature);
  return [...denied, ...ALWAYS_DENIED_FEATURES]
    .sort()
    .map((feature) => `${feature}=()`)
    .join(", ");
}
