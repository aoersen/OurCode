/**
 * Monaco worker environment — deliberately SEPARATE from monacoSetup.
 *
 * The editor core (~6 MB with its language contributions) is lazy-loaded, but
 * `MonacoEnvironment.getWorker` is a tiny registration that costs nothing at
 * startup: the `?worker` imports below only resolve to worker chunk URLs, the
 * worker code is not fetched until Monaco actually asks for it. Registering it
 * eagerly keeps the worker contract available from the first paint (and keeps
 * the existing e2e assertion meaningful) without pulling the editor into the
 * startup chunk.
 */
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'

if (typeof self !== 'undefined' && !self.MonacoEnvironment) {
  self.MonacoEnvironment = {
    getWorker(_workerId: string, label: string): Worker {
      switch (label) {
        case 'json':
          return new jsonWorker()
        case 'css':
        case 'scss':
        case 'less':
          return new cssWorker()
        case 'html':
        case 'handlebars':
        case 'razor':
          return new htmlWorker()
        case 'typescript':
        case 'javascript':
          return new tsWorker()
        default:
          return new editorWorker()
      }
    },
  }
}
