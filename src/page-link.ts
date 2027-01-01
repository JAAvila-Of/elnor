// Type-only contract for components shared with standalone previews.
// Build destinations with the functions generated in ./paths.js.
export type PageLink = {
  readonly href: string & {readonly __elnorLocalPath: true};
};
