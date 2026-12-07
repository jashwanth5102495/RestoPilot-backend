import { OwnerNotification } from './owner-notification.model';
import { OwnerDeviceToken } from './owner-device-token.model';
import { emitToTenant } from '../../shared/utils/socket';

export class AppPushService {
  /**
   * Persists the exact shift notification message for the Owner Mobile App,
   * emits a real-time Socket.IO event, and sends push notifications via Expo Push API.
   */
  static async dispatchShiftNotification(params: {
    restaurant: any;
    shiftKey: 'SHIFT_1' | 'SHIFT_2' | 'CUSTOM';
    cycleDate: string;
    title: string;
    shortSummary: string;
    message: string;
    startTime: Date;
    endTime: Date;
    reportData?: any;
  }) {
    const {
      restaurant,
      shiftKey,
      cycleDate,
      title,
      shortSummary,
      message,
      startTime,
      endTime,
      reportData,
    } = params;

    const saved = await OwnerNotification.create({
      restaurantId: restaurant._id,
      shiftKey,
      cycleDate,
      title,
      shortSummary,
      message,
      startTime,
      endTime,
      reportData,
      readByUserIds: [],
    });

    // Real-time update if the Owner App is currently open
    try {
      emitToTenant(restaurant._id.toString(), 'owner_shift_notification', saved.toObject());
    } catch {}

    // Fetch active device tokens for this restaurant or its owner
    const tokenQuery: any = {
      isActive: true,
      $or: [{ restaurantId: restaurant._id }],
    };
    if (restaurant.ownerId) {
      tokenQuery.$or.push({ userId: restaurant.ownerId });
    }

    const devices = await OwnerDeviceToken.find(tokenQuery).lean();
    const uniqueTokens = Array.from(
      new Set(
        devices
          .map((d) => d.expoPushToken)
          .filter((t) => typeof t === 'string' && (t.startsWith('ExponentPushToken[') || t.startsWith('ExpoPushToken[')))
      )
    );

    if (uniqueTokens.length === 0) {
      return { saved, pushedCount: 0 };
    }

    let pushedCount = 0;
    const chunkSize = 100;

    for (let i = 0; i < uniqueTokens.length; i += chunkSize) {
      const chunk = uniqueTokens.slice(i, i + chunkSize);
      const payloads = chunk.map((to) => ({
        to,
        sound: 'default',
        title,
        body: shortSummary,
        priority: 'high',
        channelId: 'shift-reports',
        data: {
          notificationId: saved._id.toString(),
          restaurantId: restaurant._id.toString(),
          shiftKey,
          cycleDate,
        },
      }));

      try {
        const resp = await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Accept-Encoding': 'gzip, deflate',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payloads),
        });

        if (resp.ok) {
          const json: any = await resp.json();
          const results = Array.isArray(json?.data) ? json.data : [];
          for (let idx = 0; idx < results.length; idx++) {
            const ticket = results[idx];
            if (ticket?.status === 'ok') {
              pushedCount++;
            } else if (ticket?.details?.error === 'DeviceNotRegistered') {
              // Soft-deactivate unregistered token without deleting data
              await OwnerDeviceToken.updateMany(
                { expoPushToken: chunk[idx] },
                { $set: { isActive: false } }
              );
            }
          }
        }
      } catch (pushErr) {
        console.warn('[AppPushService] Failed sending Expo push chunk:', pushErr);
      }
    }

    return { saved, pushedCount };
  }
}
