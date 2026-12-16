import { Platform } from 'react-native';

const ID = 'bullfight-daily-bonus';
export async function scheduleDailyReminder(): Promise<string> {
  if (Platform.OS === 'web') throw new Error('Daily reminders are available in the Android and iOS apps.');
  const notifications = await import('expo-notifications');
  if (Platform.OS === 'android') {
    await notifications.setNotificationChannelAsync('daily-rewards', {
      name: 'Daily reward reminders', importance: notifications.AndroidImportance.DEFAULT,
    });
  }
  const permission = await notifications.getPermissionsAsync();
  const allowed = permission.granted || (await notifications.requestPermissionsAsync({
    ios: { allowAlert: true, allowSound: false, allowBadge: false },
  })).granted;
  if (!allowed) throw new Error('Allow notifications in your device settings to enable reminders.');
  await notifications.cancelScheduledNotificationAsync(ID);
  return notifications.scheduleNotificationAsync({
    identifier: ID,
    content: { title: 'Your daily table is waiting', body: 'Open Bullfight to check your free daily rewards.', sound: false },
    trigger: { type: notifications.SchedulableTriggerInputTypes.DAILY, hour: 18, minute: 0, channelId: 'daily-rewards' },
  });
}

export async function cancelDailyReminder(): Promise<void> {
  if (Platform.OS !== 'web') {
    const notifications = await import('expo-notifications');
    await notifications.cancelScheduledNotificationAsync(ID);
  }
}
