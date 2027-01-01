// The CDN module the application imports. The browser matrix serves it from
// a local origin and replaces the port before building.
declare module "http://127.0.0.1:4393/greet@1/greet.js" {
  const greet: (name: string) => string;
  export default greet;
}
