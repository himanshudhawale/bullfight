module.exports = [{
  files: ['src/**/*.ts'],
  languageOptions: { parser: require('@typescript-eslint/parser') },
  rules: {
    'no-dupe-keys': 'error',
    'no-duplicate-case': 'error',
    'no-fallthrough': 'error',
    'no-unreachable': 'error',
  },
}];
