const { defineConfig, globalIgnores } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  globalIgnores(['dist/**', '.expo/**', 'ios/**', 'android/**', 'web-build/**']),
  expoConfig,
  { files: ['tests/**/*.cjs'], languageOptions: { globals: { __dirname: 'readonly' } } },
]);
