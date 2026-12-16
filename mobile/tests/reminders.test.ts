/// <reference types="../../server/node_modules/@types/jest" />
import { Platform } from 'react-native';
import * as notifications from 'expo-notifications';
import { scheduleDailyReminder, cancelDailyReminder } from '../src/services/reminders';

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));
jest.mock('expo-notifications', () => ({
  AndroidImportance: { DEFAULT: 3 }, SchedulableTriggerInputTypes: { DAILY: 'daily' },
  setNotificationChannelAsync: jest.fn(async () => {}),
  getPermissionsAsync: jest.fn(async () => ({ granted: false })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: true })),
  cancelScheduledNotificationAsync: jest.fn(async () => {}),
  scheduleNotificationAsync: jest.fn(async () => 'bullfight-daily-bonus'),
}));
beforeEach(() => {
  jest.clearAllMocks();
  (Platform as any).OS = 'android';
});
test('opt-in requests permission and schedules one quiet, daily device reminder', async () => {
  expect(await scheduleDailyReminder()).toBe('bullfight-daily-bonus');
  expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
  expect(notifications.cancelScheduledNotificationAsync).toHaveBeenCalledWith('bullfight-daily-bonus');
  expect(notifications.scheduleNotificationAsync).toHaveBeenCalledWith(expect.objectContaining({
    identifier: 'bullfight-daily-bonus',
    content: expect.objectContaining({ sound: false }),
    trigger: { type: 'daily', hour: 18, minute: 0, channelId: 'daily-rewards' },
  }));
});
test('denied permission cannot create a schedule', async () => {
  (notifications.requestPermissionsAsync as jest.Mock).mockResolvedValueOnce({ granted: false });
  await expect(scheduleDailyReminder()).rejects.toThrow('Allow notifications');
  expect(notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
});
test('web cannot claim to schedule reminders, and cancellation targets only our reminder', async () => {
  (Platform as any).OS = 'web';
  await expect(scheduleDailyReminder()).rejects.toThrow('Android and iOS');
  expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
  (Platform as any).OS = 'android';
  await cancelDailyReminder();
  expect(notifications.cancelScheduledNotificationAsync).toHaveBeenCalledWith('bullfight-daily-bonus');
});
