import {prepareView} from './boot.mjs';
import {startPageNavigation} from '/page-navigation.mjs';

startPageNavigation({
  root: document.querySelector('main'),
  async prepare({read}) {
    return prepareView(await read());
  }
});
