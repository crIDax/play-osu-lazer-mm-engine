import js from '@eslint/js';
import betterMaxParameters from 'eslint-plugin-better-max-params';
import security from 'eslint-plugin-security';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
    globalIgnores(['**/dist/**', '**/coverage/**']),
    js.configs.recommended,
    tseslint.configs.recommended,
    sonarjs.configs.recommended,
    unicorn.configs.recommended,
    security.configs.recommended,
    {
        languageOptions: { globals: globals.node }
    },
    {
        plugins: { 'better-max-params': betterMaxParameters },
        rules: {
            '@typescript-eslint/no-explicit-any': 'warn',
            '@typescript-eslint/no-unused-vars': 'error',
            'better-max-params/better-max-params': ['error', { func: 2 }],
            'max-lines-per-function': [
                'error',
                { max: 100, skipBlankLines: true }
            ],
            'no-magic-numbers': [
                'error',
                {
                    detectObjects: false,
                    enforceConst: true,
                    ignore: [0, 1, -1, 2, 1000, 60, 24],
                    ignoreArrayIndexes: true
                }
            ],
            'security/detect-object-injection': 'off',
            'unicorn/no-null': 'off',
            'unicorn/prevent-abbreviations': [
                'error',
                {
                    replacements: { mod: false, db: false }
                }
            ]
        }
    },
    {
        files: ['apps/engine/src/**/*.ts'],
        rules: { 'no-console': 'error' }
    },
    {
        files: ['packages/domain/src/**/*.ts'],
        ignores: ['**/test/**'],
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    patterns: [
                        {
                            group: ['node:*'],
                            message: 'Domain must not use Node APIs.'
                        },
                        {
                            group: ['../*/*'],
                            message: 'Import other slices through their barrel.'
                        }
                    ]
                }
            ],
            'no-restricted-globals': [
                'error',
                'process',
                'Buffer',
                '__dirname',
                '__filename',
                'require'
            ],
            'no-restricted-syntax': [
                'error',
                {
                    selector: 'ImportExpression[source.value=/^node:/]',
                    message: 'Domain must not use Node APIs.'
                }
            ]
        }
    },
    {
        files: ['**/test/**', '**/*.test.*'],
        rules: {
            'max-lines-per-function': 'off',
            'no-magic-numbers': 'off',
            'sonarjs/no-hardcoded-passwords': 'off',
            'sonarjs/no-hardcoded-secrets': 'off',
            'sonarjs/no-nested-functions': 'off',
            'unicorn/consistent-function-scoping': 'off'
        }
    }
]);
