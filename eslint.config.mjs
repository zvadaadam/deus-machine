import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";

const reactHookWarnings = Object.fromEntries(
  Object.keys(reactHooks.configs.recommended.rules).map((ruleName) => [ruleName, "warn"])
);

// Shared across all apps/web no-restricted-imports blocks because ESLint flat
// config replaces rule options per-rule rather than deep-merging them.
const webProtocolRestrictedPaths = [
  {
    name: "@zvada/agent-server/protocol",
    message:
      "Renderer: import values from the narrowest subpath (@zvada/agent-server/protocol/{guards,selectors,seq-cursor,factories}) and types from @shared/protocol-types.",
  },
];

const webCrossAppRestrictedPatterns = [
  {
    group: [
      "**/apps/backend/**",
      "**/apps/desktop/**",
      "**/apps/cloud-relay/**",
      "**/apps/preview-relay/**",
    ],
    message: "Renderer code cannot import server, desktop, or worker internals; use shared/.",
  },
];

const tsFiles = [
  "apps/**/*.{ts,tsx}",
  "packages/**/*.{ts,tsx}",
  "shared/**/*.ts",
  "scripts/**/*.ts",
  "test/**/*.ts",
];
const jsFiles = [
  "*.config.{js,cjs,mjs}",
  "apps/**/*.{js,cjs,mjs}",
  "packages/**/*.{js,cjs,mjs}",
  "scripts/**/*.{js,cjs,mjs}",
  "test/**/*.{js,cjs,mjs}",
];

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/out/**",
      "**/node_modules/**",
      "**/.wrangler/**",
      "dist-electron/**",
      "apps/agent-server/dist/**",
      "apps/cli/bundles/**",
    ],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: tsFiles,
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "no-undef": "off",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-require-imports": "warn",
      "@typescript-eslint/no-unsafe-function-type": "warn",
      "no-empty": "warn",
      "no-useless-escape": "warn",
    },
  },
  {
    files: ["apps/web/**/*.{ts,tsx}", "apps/landing/**/*.{ts,tsx}"],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHookWarnings,
      // Vite HMR hint only — creates noise on shadcn UI primitives and co-located
      // provider hooks while catching zero runtime bugs.
      "react-refresh/only-export-components": "off",
      // A VALUE from the protocol barrel drags that whole module graph — zod
      // included — into the browser bundle. Values come from the narrowest
      // subpath (guards / selectors / seq-cursor / factories); TYPES come from
      // @shared/protocol-types, which is erased. The one module that has no
      // zod-free subpath available (the fold) disables this on its import line
      // with the reason. See shared/protocol-types.ts.
      "no-restricted-imports": [
        "error",
        {
          paths: webProtocolRestrictedPaths,
          patterns: webCrossAppRestrictedPatterns,
        },
      ],
    },
  },
  // Web downward layer boundaries: lower layers never reach back up into @/app,
  // and @/platform stays strictly below @/features.
  {
    files: [
      "apps/web/src/features/**/*.{ts,tsx}",
      "apps/web/src/components/**/*.{ts,tsx}",
      "apps/web/src/shared/**/*.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: webProtocolRestrictedPaths,
          patterns: [
            ...webCrossAppRestrictedPatterns,
            {
              group: ["@/app", "@/app/*", "@/app/**"],
              message:
                "Lower web layers (features, components, shared) must not import from @/app — move shared providers or types downward.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/web/src/platform/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: webProtocolRestrictedPaths,
          patterns: [
            ...webCrossAppRestrictedPatterns,
            {
              group: ["@/app", "@/app/*", "@/app/**"],
              message: "Platform layer must not import from @/app.",
            },
            {
              group: ["@/features", "@/features/*", "@/features/**"],
              message:
                "Platform layer must not import from @/features — keep transport and native adapters below features.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/runtime-client/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/*", "@shared/*", "**/apps/**", "**/shared/**"],
              message: "The runtime client cannot depend on the consuming app.",
            },
            {
              group: [
                "react",
                "react/*",
                "react-dom",
                "react-dom/*",
                "@tanstack/react-query",
                "@tanstack/react-query/*",
              ],
              message: "Keep this package framework-independent; /query uses @tanstack/query-core.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/backend/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/apps/web/**",
                "**/apps/desktop/**",
                "**/apps/cloud-relay/**",
                "**/apps/preview-relay/**",
              ],
              message:
                "Backend source cannot import frontend, desktop, or Cloudflare Worker internals; share contracts via shared/.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/cloud-relay/src/**/*.ts", "apps/preview-relay/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/apps/backend/**", "**/apps/web/**", "**/apps/desktop/**"],
              message:
                "Cloudflare Workers must stay isolated from Node backend, web, and desktop code; share contracts via shared/.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/cloud-relay/**/*.{ts,tsx}", "apps/preview-relay/**/*.{ts,tsx}"],
    languageOptions: {
      globals: {
        ...globals.worker,
      },
    },
  },
  {
    files: [
      "**/*.test.{ts,tsx}",
      "**/*.spec.{ts,tsx}",
      "test/**/*.{ts,tsx}",
      "apps/**/test/**/*.{ts,tsx}",
      "packages/**/test/**/*.{ts,tsx}",
    ],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.vitest,
      },
    },
  },
  {
    extends: [js.configs.recommended],
    files: jsFiles,
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-empty": "warn",
      "no-useless-escape": "warn",
    },
  },
  {
    files: ["apps/web/**/*.{js,mjs}", "apps/landing/**/*.{js,mjs}"],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
  },
  {
    files: ["**/*.cjs"],
    languageOptions: {
      sourceType: "commonjs",
    },
  }
);
