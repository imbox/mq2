'use strict'
const js = require('@eslint/js')
const { defineConfig } = require('eslint/config')
const prettierRecommended = require('eslint-plugin-prettier/recommended')
const pluginPromise = require('eslint-plugin-promise')
const nodePlugin = require('eslint-plugin-n')

module.exports = defineConfig([
  js.configs.recommended,
  pluginPromise.configs['flat/recommended'],
  nodePlugin.configs['flat/recommended'],
  prettierRecommended,
  {
    rules: {
      'no-unused-vars': [
        'error',
        {
          args: 'all',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_'
        }
      ],
      'n/no-unpublished-require': 'off'
    }
  }
])
