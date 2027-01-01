import {parseCookie} from "cookie";

// cookie is a CommonJS package: the named import works as it does in Node.
export function themeFrom(header: string): string {
  return parseCookie(header).theme ?? "light";
}
