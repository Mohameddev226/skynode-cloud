/**
 * Integration tests that need a real, disposable PostgreSQL server.
 * They are skipped unless SQL_EDITOR_TEST_ADMIN_URL is set; see
 * src/database-studio/sql-editor/sql-editor.int-spec.ts. Never point this at production.
 */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.int-spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  testEnvironment: 'node',
  testTimeout: 60000,
};
