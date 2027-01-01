import {mount} from './App.eln';

const receipt = document.querySelector('output');
mount(document.querySelector('#feedback'), {question: 'Was this helpful?'}, {
  answered(helpful) {
    receipt.textContent = helpful ? 'Thanks for the feedback.' : 'We will review this section.';
  }
});
