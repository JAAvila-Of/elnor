const main = document.querySelector('main');
const entries = new Map(JSON.parse(decodeURIComponent(main.dataset.entries)));
main.removeAttribute('data-entries');
let dispose;

export async function prepareView(view) {
  if (!entries.has(view.name)) throw Error('Unknown page');
  const {mount} = await import(entries.get(view.name));
  return () => {
    const next = document.createElement('div');
    const release = mount(next, view.props);
    dispose?.();
    dispose = release;
    document.title = view.title;
    document.querySelector('meta[name="description"]').content = view.description;
    document.querySelector('[role="status"]').textContent = view.title;
    main.replaceChildren(next);
    main.focus();
  };
}

const initial = await prepareView(JSON.parse(decodeURIComponent(main.dataset.initial)));
initial();
main.removeAttribute('data-initial');
