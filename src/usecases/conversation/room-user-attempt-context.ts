import { AsyncLocalStorage } from 'node:async_hooks';
import type { RoomUserAttempt } from './entry-repository';

// Installed only around the SDK's verified tool dispatch, never by an HTTP caller or tool parameters.
export const roomUserAttemptContext = new AsyncLocalStorage<{
  invokeId: string;
  attempt: RoomUserAttempt;
  isCurrent(): boolean;
}>();

// Separate capability for ordinary room dispatch, never inferred from a receipt binding.
export const roomTeamDispatchContext = new AsyncLocalStorage<{
  invokeId: string;
  attempt: string;
  isCurrent(): boolean;
}>();

// Hot replies may execute in a successor SDK generation under the same host prompt.
export const teamReplyContext = new AsyncLocalStorage<{
  invokeId: string;
  yieldId: string;
  attempt: string;
  isCurrent(): boolean;
}>();
