import { page } from "./page.js";

export const load = page.load(({ params }) => {
  const { branch } = params;
  return page.view({
    title: "Catalog",
    description: branch + " catalog",
    props: { branch }
  });
});
