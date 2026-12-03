import { getPreferences, isQuietAt, type NotificationTopic } from './preferences.js';
import { toast } from '../../ui/toast.js';

export interface NotificationResult {
  inApp: boolean;
  system: boolean;
}

/**
 * Single funnel for notifications: quiet hours first, then each enabled channel.
 * Returns which channels actually fired so callers (and the settings page) can report honestly.
 */
export function notify(topic: NotificationTopic, title: string, body: string): NotificationResult {
  const preferences = getPreferences().notifications;
  if (isQuietAt(preferences.quiet)) return { inApp: false, system: false };
  let inApp = false;
  let system = false;
  if (preferences.inApp[topic]) {
    toast({ title, description: body, tone: topic === 'errors' ? 'error' : 'info' });
    inApp = true;
  }
  if (preferences.system[topic] && typeof window !== 'undefined') {
    const bridge = window.horae;
    if (bridge && typeof bridge.showNotification === 'function') {
      void bridge
        .showNotification({ title: title.slice(0, 120), body: body.slice(0, 500) })
        .catch(() => {});
      system = true;
    }
  }
  return { inApp, system };
}
