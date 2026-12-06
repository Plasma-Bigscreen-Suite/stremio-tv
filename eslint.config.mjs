import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'coverage/', 'test-results/', 'test/shots/', 'native/build/', 'native/third_party/'] },
  js.configs.recommended,
  {
    // The web UI: ES modules that run in the browser (Qt WebEngine).
    files: ['ui/js/**/*.js'],
    languageOptions: { sourceType: 'module', globals: globals.browser },
  },
  {
    // Injected by the native shell after qwebchannel.js.
    files: ['native/bridge.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, qt: 'readonly', QWebChannel: 'readonly' } },
  },
  {
    // Tests and their helpers run in Node; the functions they pass to the
    // page run in the browser.
    files: ['test/**/*.js'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node, ...globals.browser } },
  },
];
