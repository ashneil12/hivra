import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import reactPlugin from "eslint-plugin-react";
import { hivraGuardsPlugin } from "./eslint-rules/hivra-guards.cjs";
import { hivraRatchetPlugin } from "./eslint-rules/slop-ratchet-guards.cjs";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next.nosync/**",
    "out/**",
    "build/**",
    "coverage/**",
    ".jest-cache/**",
    ".vercel/**",
    "next-env.d.ts",
    // Staged by scripts/stage-litepaper.mjs (predev/prebuild) from the
    // reviewed root litepaper source, including minified vendor bundles.
    // Gitignored generated output; not dashboard source.
    "public/docs/litepaper/**",
    "**/*.bak",
    "**/eslint-errors.txt",
    "**/eslint_output.txt",
    "**/eslint_report.json",
    "**/lint-results.json",
    "**/lint_output.txt",
    "**/test_failures.txt",
    "**/check_*.ts",
    "**/decrypt.py",
    "**/fix_*.js",
    "**/fix_*.py",
    "**/fix_*.ts",
    "**/replace-text.js",
    "**/get_key.py",
    "**/scratch.js",
    "**/scratch.py",
    "**/test-db.js",
    "**/test-db.ts",
    "**/test-sidecar.js",
    "**/test_db.ts",
    "**/test_decrypt.ts",
    "**/test_script.ts",
    "**/deploy_key",
    "**/temp_key",
  ]),
  {
    plugins: {
      react: reactPlugin,
      hivra: hivraGuardsPlugin,
      "hivra-ratchet": hivraRatchetPlugin,
    },
    settings: {
      react: {
        version: "detect",
      },
    },
    rules: {
      "@typescript-eslint/no-require-imports": "warn",
      "react/no-unescaped-entities": "warn",
      "@typescript-eslint/ban-ts-comment": "warn",
      // Direct console.* calls go through Vercel Logs unstructured. Use the
      // `log` from "@/lib/logger" (server) or `clientLog` from
      // "@/lib/client/logger" (client) so every entry has source/route/userId
      // and 5xx errors are mirrored to ops_events. Default is "warn" so a
      // historical call in a UI component doesn't block lint; the override
      // below upgrades server code (API routes + lib) to "error" since
      // those have been fully migrated.
      "no-console": "warn",
    }
  },
  {
    files: [
      "**/src/**/*.{ts,tsx,js,mjs}",
      "**/__tests__/**/*.{ts,tsx,js,mjs}",
    ],
    rules: {
      "hivra/no-polynomial-trim-regex": "error",
      "hivra/no-html-script-regex": "error",
      "hivra/no-url-substring-host-check": "error",
    },
  },
  {
    files: [
      "**/src/**/*.{ts,tsx,js,mjs}",
    ],
    ignores: [
      "**/__tests__/**",
      "**/__mocks__/**",
      "**/*.test.ts",
      "**/*.test.tsx",
    ],
    rules: {
      "hivra/no-postgrest-mutation-or-select": "error",
    },
  },
  {
    files: [
      "**/src/app/api/cron/**/*.ts",
      "**/src/lib/recovery/**/*.ts",
    ],
    ignores: [
      "**/__tests__/**",
      "**/*.test.ts",
    ],
    rules: {
      "hivra/no-bypassed-payer-guard": "error",
    },
  },
  {
    files: [
      "**/src/app/api/**/*.ts",
      "**/src/app/api/**/*.tsx",
      "**/src/lib/v1/**/*.ts",
    ],
    ignores: [
      "**/src/app/api/cron/**",
      "**/src/app/api/admin/**",
      "**/src/app/api/internal/**",
      "**/__tests__/**",
      "**/*.test.ts",
      "**/*.test.tsx",
    ],
    rules: {
      "hivra/no-public-serializer-leaks": "error",
    },
  },
  {
    files: [
      "**/__tests__/**/*.ts",
      "**/__tests__/**/*.tsx",
      "**/*.test.ts",
      "**/*.test.tsx",
    ],
    rules: {
      "hivra/no-unhygienic-test-fixtures": "error",
    },
  },
  {
    files: [
      "**/src/components/**/*.ts",
      "**/src/components/**/*.tsx",
      "**/src/app/**/*.ts",
      "**/src/app/**/*.tsx",
    ],
    ignores: [
      "**/src/app/api/**",
      "**/__tests__/**",
      "**/__mocks__/**",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.d.ts",
    ],
    rules: {
      "hivra/no-banned-user-copy": "error",
    },
  },
  {
    files: ["**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      "no-console": "off",
    },
  },
  {
    // Server code has been fully migrated to the structured logger — any new
    // console.* call in API routes or non-client lib code should fail lint.
    files: [
      "**/src/app/api/**/*.ts",
      "**/src/app/api/**/*.tsx",
      "**/src/lib/**/*.ts",
      "**/src/lib/**/*.tsx",
    ],
    ignores: [
      "**/src/lib/client/**",
      "**/src/lib/logger.ts",
      "**/src/lib/services/sidecar-script.ts",
      "**/__tests__/**",
      "**/__mocks__/**",
      "**/*.test.ts",
      "**/*.test.tsx",
    ],
    rules: {
      "no-console": "error",
    },
  },
  {
    // The logger modules are the canonical place where console.* lives.
    // Tests need to spy on console.error/warn, and ops scripts (the *.ts
    // files under scripts/) intentionally write to stdout. sidecar-script.ts
    // is not a Node module — it's a string template that ships to and runs
    // on remote agent hosts where the dashboard's logger is not available.
    files: [
      "**/src/lib/logger.ts",
      "**/src/lib/client/logger.ts",
      "**/src/lib/services/sidecar-script.ts",
      "**/__tests__/**",
      "**/__mocks__/**",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/scripts/**",
    ],
    rules: {
      "no-console": "off",
    },
  }
]);

eslintConfig.push(
  {
    files: [
      "**/src/components/**/*.ts",
      "**/src/components/**/*.tsx",
      "**/src/hooks/**/*.ts",
      "**/src/hooks/**/*.tsx",
      "**/src/lib/client/**/*.ts",
      "**/src/lib/client/**/*.tsx",
    ],
    ignores: ["**/__tests__/**", "**/__mocks__/**", "**/e2e/**", "**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/*.spec.tsx"],
    rules: {
      "hivra-ratchet/no-server-import-in-client": "error",
    },
  },
  {
    files: [
      "**/src/lib/services/**/*.ts",
      "**/src/lib/billing/**/*.ts",
      "**/src/lib/hetzner/**/*.ts",
      "**/src/lib/proxmox/**/*.ts",
      "**/src/lib/recovery/**/*.ts",
      "**/src/lib/ops/**/*.ts",
      "**/src/app/api/**/*.ts",
    ],
    ignores: ["**/__tests__/**", "**/__mocks__/**", "**/e2e/**", "**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/*.spec.tsx"],
    rules: {
      "hivra-ratchet/no-ui-import-in-services": "error",
    },
  },
  {
    files: [
      "**/src/components/**/*.ts",
      "**/src/components/**/*.tsx",
      "**/src/app/**/*.ts",
      "**/src/app/**/*.tsx",
      "**/src/hooks/**/*.ts",
      "**/src/hooks/**/*.tsx",
      "**/src/lib/client/**/*.ts",
      "**/src/lib/client/**/*.tsx",
    ],
    ignores: [
      "**/src/app/api/**",
      "**/src/hooks/primitives/**",
      "**/__tests__/**",
      "**/__mocks__/**",
      "**/e2e/**",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.spec.ts",
      "**/*.spec.tsx",
    ],
    rules: {
      "hivra-ratchet/no-new-use-effect": "error",
      "hivra-ratchet/no-new-raw-timers": "error",
    },
  }
);

export default eslintConfig;
