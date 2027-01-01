import { page } from "./page.js";

export const load = page.load(({ params, query }) => {
  const { branch, isbn } = params;
  if (isbn !== "00123") return null;

  const format = query.format ?? "full";
  const book = { branch, isbn, format, inventoryNote: "staff-only" };
  return page.view({
    title: "Book " + isbn,
    description: format + " edition",
    props: book
  });
});
