import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/", "build/", "release/", "coverage/", "node_modules/", "tmp/"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["src/desktop/**/*.ts", "desktop/**/*.{js,cjs,mjs}"],
    rules: {
      "no-alert": "error",
      "no-restricted-properties": [
        "error",
        ...["showMessageBox", "showMessageBoxSync", "showErrorBox"].map((property) => ({
          property,
          message: "Use Ekiden’s in-app dialogs for messages and confirmations.",
        })),
      ],
    },
  },
  { files: ["site/client.js"], languageOptions: { globals: { ...globals.browser } } },
  prettier,
);
