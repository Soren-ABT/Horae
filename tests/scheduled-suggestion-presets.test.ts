import { afterEach, expect, it, vi } from 'vitest';
import {
  draftForTask,
  recurrenceOf,
} from '../apps/desktop/src/renderer/features/scheduled/schedule-draft.js';
import { suggestions } from '../apps/desktop/src/renderer/features/scheduled/scheduled-view.js';

afterEach(() => vi.useRealTimers());

it('opens each suggestion with its own name, instructions and advertised cadence', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 6, 12)); // Sunday in the device's local calendar.
  const defaultTime = draftForTask().time;
  const schedules = Object.fromEntries(
    suggestions.map((suggestion) => {
      const draft = draftForTask(undefined, suggestion);
      expect(draft.title).toBe(suggestion.title);
      expect(draft.instruction).toBe(suggestion.body);
      expect(draft.time).toBe(defaultTime);
      return [suggestion.id, recurrenceOf(draft)];
    }),
  );
  expect(schedules).toEqual({
    prototype: { kind: 'weekly', weekdays: [7], time: defaultTime },
    reading: { kind: 'weekly', weekdays: [6], time: defaultTime },
    price: { kind: 'daily', time: defaultTime },
    music: { kind: 'weekly', weekdays: [7], time: defaultTime },
    weekend: { kind: 'weekly', weekdays: [4], time: defaultTime },
    mail: { kind: 'daily', time: defaultTime },
  });
});
