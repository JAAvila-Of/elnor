import {startPageNavigation} from '/page-navigation.mjs';
import {mount} from '/desk/entry.mjs';

const main = document.querySelector('main');
const {initialTasks, initial} = JSON.parse(decodeURIComponent(main.dataset.desk));
main.removeAttribute('data-desk');
const status = document.querySelector('[role="status"]');
const removed = new Set();
let router;
let show;
let focusFrame;

function display(id, message) {
  document.title = id ? id + ' · Task desk' : 'Task desk';
  document.querySelector('meta[name="description"]').content = id ? id + ' · ' + message : message;
  status.textContent = id ?? message;
  show(id, message);
  cancelAnimationFrame(focusFrame);
  const previous = document.activeElement;
  if (id) focusFrame = requestAnimationFrame(() => {
    if (previous !== document.activeElement && document.activeElement !== document.body) return;
    const heading = main.querySelector('.task-details h2');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  });
}

const navigation = {
  observe(onShow, confirmLeave) {
    show = onShow;
    router = startPageNavigation({
      root: main,
      selector: '.task-row a[href]',
      eager: true,
      confirmLeave,
      async prepare({url, local, read}) {
        if (local && !removed.has(local)) return () => display(local, 'Local task');
        if (url.pathname === '/') return () => display(null, 'Choose a task');
        display(null, 'Loading task…');
        const {id, activity} = await read();
        return () => removed.has(id) ? display(null, 'Task not found') : display(id, activity);
      },
      onError(error) {
        display(null, error.status === 404 ? 'Task not found' : 'Unable to load task');
      }
    });
    return () => {
      cancelAnimationFrame(focusFrame);
      router.dispose();
    };
  },
  editing(value) { router.guard(value); },
  decide(discard) {
    router.decide(discard);
    if (!discard) main.querySelector('.task-details input')?.focus();
  },
  local(id) { router.local('/', id); },
  remove(id) {
    removed.add(id);
    router.guard(false);
    router.local('/', null, {replace:true});
  }
};

mount(main, {initialTasks, navigation});
if (initial) display(initial.id, initial.activity);
