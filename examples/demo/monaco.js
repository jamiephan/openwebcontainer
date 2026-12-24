// A trimmed Monaco build: the editor core + its features, and only the languages the demo's
// templates use. The language workers are separate bundles (see scripts/build.mjs) loaded from
// the same origin, which keeps the page cross-origin isolated (COOP/COEP) without a CDN.
import * as monaco from 'monaco-editor/editor';
// All editor features: the CSS/HTML/JSON/TS language features import them anyway (via
// internal/common/workers.js), so cherry-picking `features/*` would not make the bundle smaller.
import 'monaco-editor/features/register.all';
import 'monaco-editor/languages/definitions/javascript/register';
import 'monaco-editor/languages/definitions/typescript/register';
import 'monaco-editor/languages/definitions/css/register';
import 'monaco-editor/languages/definitions/scss/register';
import 'monaco-editor/languages/definitions/less/register';
import 'monaco-editor/languages/definitions/html/register';
import 'monaco-editor/languages/definitions/markdown/register';
import 'monaco-editor/languages/definitions/python/register';
import 'monaco-editor/languages/definitions/ruby/register';
import 'monaco-editor/languages/definitions/php/register';
import 'monaco-editor/languages/definitions/java/register';
import 'monaco-editor/languages/definitions/ini/register';
import 'monaco-editor/languages/definitions/shell/register';
import 'monaco-editor/languages/definitions/sql/register';
import 'monaco-editor/languages/definitions/xml/register';
import 'monaco-editor/languages/definitions/yaml/register';
import 'monaco-editor/languages/features/css/register';
import 'monaco-editor/languages/features/html/register';
import 'monaco-editor/languages/features/json/register';
import * as ts from 'monaco-editor/languages/features/typescript/register';

const WORKERS = {
  json: 'json',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'html',
  handlebars: 'html',
  razor: 'html',
  typescript: 'ts',
  javascript: 'ts',
};

self.MonacoEnvironment = {
  getWorker(_, label) {
    const name = WORKERS[label] ?? 'editor';
    return new Worker(new URL(`./monaco/${name}.worker.js`, import.meta.url), { type: 'module', name: `monaco-${name}` });
  },
};

// There are no lib/@types declarations in the browser, so semantic checks would flag every
// `require('express')` or DOM global. Keep syntax errors, completions, hovers and go-to-definition.
const compilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.NodeJs,
  jsx: ts.JsxEmit.Preserve,
  allowJs: true,
  allowNonTsExtensions: true,
  esModuleInterop: true,
};
for (const defaults of [ts.javascriptDefaults, ts.typescriptDefaults]) {
  defaults.setCompilerOptions(compilerOptions);
  defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false, noSuggestionDiagnostics: true });
  defaults.setEagerModelSync(true);
}

const LANGUAGES = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', es6: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json', map: 'json', webmanifest: 'json',
  css: 'css', scss: 'scss', less: 'less', pcss: 'css', postcss: 'css',
  html: 'html', htm: 'html', xhtml: 'html', vue: 'html', svelte: 'html', astro: 'html', hbs: 'handlebars',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  py: 'python', pyi: 'python', rb: 'ruby', ru: 'ruby', rake: 'ruby', gemspec: 'ruby', erb: 'html', php: 'php', java: 'java',
  ini: 'ini', toml: 'ini', properties: 'ini', sh: 'shell', bash: 'shell', sql: 'sql', xml: 'xml', yaml: 'yaml', yml: 'yaml',
};
const FILENAMES = { '.babelrc': 'json', '.eslintrc': 'json', '.prettierrc': 'json', '.swcrc': 'json', gemfile: 'ruby', rakefile: 'ruby', 'composer.lock': 'json' };

/** Monaco language id for a path, from its file name / extension (plaintext when unknown). */
export function languageFor(path) {
  const base = path.split('/').pop().toLowerCase();
  if (FILENAMES[base]) return FILENAMES[base];
  const dot = base.lastIndexOf('.');
  return (dot > 0 && LANGUAGES[base.slice(dot + 1)]) || 'plaintext';
}

// A dark theme that blends into the page (style.css custom properties).
monaco.editor.defineTheme('owc-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#0e1116',
    'editor.foreground': '#d6dde6',
    'editorLineNumber.foreground': '#4b5563',
    'editorLineNumber.activeForeground': '#8b95a3',
    'editor.lineHighlightBackground': '#151a21',
    'editor.lineHighlightBorder': '#00000000',
    'editorCursor.foreground': '#6cb6ff',
    'editor.selectionBackground': '#1f3147',
    'editorWidget.background': '#151a21',
    'editorWidget.border': '#262d37',
    'editorSuggestWidget.background': '#151a21',
    'editorSuggestWidget.border': '#262d37',
    'editorSuggestWidget.selectedBackground': '#1f3147',
    'editorHoverWidget.background': '#151a21',
    'editorHoverWidget.border': '#262d37',
    'editorGutter.background': '#0e1116',
    'scrollbarSlider.background': '#262d3780',
    'scrollbarSlider.hoverBackground': '#3a455380',
    'minimap.background': '#0e1116',
    focusBorder: '#6cb6ff00',
  },
});

export { monaco };
