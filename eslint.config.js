import ts from 'typescript-eslint';
export default [
  { ignores: ['generated/**', 'dist/**', 'coverage/**', 'node_modules/**'] },
  ...ts.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/generated/**', '@prisma/client', 'pg', '@prisma/adapter-pg'],
              message: 'Use the scoped database capability',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/infrastructure/database/**', 'tests/**'],
    rules: { 'no-restricted-imports': 'off' },
  },
];
