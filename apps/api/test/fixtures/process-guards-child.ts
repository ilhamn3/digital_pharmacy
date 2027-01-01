/** Run as its own process by db_resilience.test.ts: first a lost promise, then a thrown error. */
import { installProcessGuards } from '../../src/utils/process-guards.js';

installProcessGuards();
void Promise.reject(new Error('lost promise'));
setTimeout(() => {
  console.log('still running after the lost promise');
  setTimeout(() => {
    throw new Error('broken state');
  }, 10);
}, 200);
setTimeout(() => console.log('must not be reached'), 3000);
