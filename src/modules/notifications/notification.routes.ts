import { Router } from 'express';
import { NotificationController } from './notification.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { requireTenant } from '../../middleware/tenant.middleware';

const router = Router();
router.use(authenticate, requireTenant);

router.get('/owner/dashboard', NotificationController.getOwnerDashboard);
router.get('/owner/list', NotificationController.getOwnerNotifications);
router.post('/owner/read/:id', NotificationController.markNotificationRead);
router.post('/owner/read-all', NotificationController.markAllNotificationsRead);
router.post('/owner/register-device', NotificationController.registerDeviceToken);
router.post('/owner/unregister-device', NotificationController.unregisterDeviceToken);
router.post('/owner/test-shift', NotificationController.sendTestAppNotification);
router.get('/owner/custom-report', NotificationController.getCustomDateRangeReport);
router.get('/owner/custom-report/pdf', NotificationController.downloadCustomDateRangeReportPdf);

export default router;
