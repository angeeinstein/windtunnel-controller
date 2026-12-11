import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'src/api/schema.d.ts'] },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: { ecmaVersion: 2022, globals: globals.browser },
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // The app does not use the React Compiler. Canvas components keep their drawing state in
      // refs on purpose, and time-based displays re-render from a ticking hook (useNow), so these
      // two compiler-oriented rules do not fit.
      'react-hooks/refs': 'off',
      'react-hooks/purity': 'off',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // Dialog modules export an imperative open function next to their component (like the
    // mockup's WT.modal / WT.keypad); hot reload of those files reloads the page, which is fine.
    files: ['src/ui/dialogs.tsx', 'src/chart/PlotDialog.tsx', 'src/chart/ChartPanel.tsx', 'src/views/ExportDialog.tsx', 'src/views/Library.tsx', 'src/views/Tuning.tsx', 'src/views/NodeParts.tsx', 'src/App.tsx', 'src/views/sequences/*.tsx', 'src/ui/HelpButton.tsx'],
    rules: { 'react-refresh/only-export-components': 'off' },
  },
);
