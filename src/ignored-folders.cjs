// Folders of dependencies and generated output, wherever in a workspace
// they are: the Surface language service's scan of a workspace skips them,
// and so do the VS Code extension's first scan and every watcher of it
// (editors/vscode/ignored-folders.cjs gives it this list), so both know the
// same Surface files. CommonJS, as the extension loads it before anything.
module.exports = Object.freeze(['node_modules', 'dist', '.git', '.elnor', '.elnor-authoring-output']);
