import {defineConfig} from 'vite';
import {elnor} from '../../src/vite.mjs';

export default defineConfig({
  base: '/guide/',
  plugins: [elnor()]
});
