import type {TaskInput} from './task-input-schema.js';
import type {PageLink} from '../../src/page-link.js';

export type {TaskInput} from './task-input-schema.js';
export type TaskStatus = 'open' | 'in-progress' | 'done';
export type TaskPriority = TaskInput['priority'];

export interface Task extends TaskInput {
  id: string;
  status: TaskStatus;
}

export type TaskFilter = 'all' | TaskStatus;

export type TaskLink = (id: string) => PageLink;
export type TaskLinks = ReadonlyMap<string, PageLink>;

export interface TaskNavigation {
  observe(show: (id: string | null, message: string) => void,
          confirm: () => void): () => void;
  editing(active: boolean): void;
  decide(discard: boolean): void;
  local(id: string): void;
  remove(id: string): void;
}
