import { defineConfig } from 'eslint/config';
import eslintConfigPrettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

// Type-aware linting (strict + stylistic presets of typescript-eslint) over every TypeScript file, tests and e2e/
// included; each file is checked with the nearest tsconfig.json (e2e/ needs its own install for the Playwright
// types). Violations that existed when this was switched on are recorded in eslint-suppressions.json: they don't
// fail `npm run lint`, but any new one does. Rewritten code sheds its entries; drop them with
// `npx eslint . --prune-suppressions`. Never add entries by hand.
export default defineConfig(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'data/**',
      'data-dev/**',
      'docker/**',
      'frontend/public/**',
      'backend/locales/**',
      '**/test-results/**',
      '**/playwright-report/**',
    ],
  },

  {
    files: ['**/*.{ts,mts}'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // checksVoidReturn is relaxed for callback arguments and JSX-like attributes: async event handlers are the
      // norm in the DOM UI and handle their own errors.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { arguments: false, attributes: false } },
      ],
    },
  },
  // Build tool configs belong to no tsconfig: linted without type information.
  {
    files: ['*/vite.config.ts', '*/vitest.config.{ts,mts}'],
    extends: [tseslint.configs.disableTypeChecked],
  },

  // Backend: the logger, not console.
  {
    files: ['backend/src/**/*.ts'],
    rules: { 'no-console': ['error', { allow: ['warn', 'error'] }] },
  },

  // The CSP sets `require-trusted-types-for 'script'`, so assigning a string to innerHTML throws at runtime in
  // Chromium — and only there, and only in production. Catch it at lint time instead. utils/html.ts is the single
  // sanitising sink; everything else goes through setHtml(). (audit CSP-1)
  {
    files: ['frontend/src/**/*.ts'],
    ignores: ['frontend/src/utils/html.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'AssignmentExpression > MemberExpression[property.name=/^(innerHTML|outerHTML)$/]',
          message:
            'Assigning innerHTML/outerHTML violates the Trusted Types CSP. Use setHtml(el, html) from utils/html.',
        },
        {
          selector: "CallExpression > MemberExpression[property.name='insertAdjacentHTML']",
          message: 'insertAdjacentHTML violates the Trusted Types CSP. Use insertHtml(el, position, html) from utils/html.',
        },
        {
          selector: "CallExpression[callee.name='eval']",
          message: 'eval is blocked by the CSP.',
        },
        {
          selector: "NewExpression[callee.name='Function']",
          message: 'new Function is blocked by the CSP.',
        },
      ],
    },
  },

  eslintConfigPrettier,
);
