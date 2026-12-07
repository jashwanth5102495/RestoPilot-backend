import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { Restaurant } from '../restaurants/restaurant.model';
import { Order, OrderStatus, PaymentStatus } from '../orders/order.model';
import { Ingredient } from '../ingredients/ingredient.model';
import { OwnerNotification } from './owner-notification.model';
import { OwnerDeviceToken } from './owner-device-token.model';
import {
  calculateShiftRange,
  fetchPeriodData,
  getTimezoneOffsetString,
  sendRestaurantShiftReport,
} from './cron.service';
import { PdfService, ReportData } from './pdf.service';

function parseCustomDateRange(fromDateRaw: unknown, toDateRaw: unknown, tz: string) {
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: tz });
  const fromDate = typeof fromDateRaw === 'string' && dateRegex.test(fromDateRaw.trim())
    ? fromDateRaw.trim()
    : todayStr;
  const toDate = typeof toDateRaw === 'string' && dateRegex.test(toDateRaw.trim())
    ? toDateRaw.trim()
    : fromDate;

  if (fromDate > toDate) {
    throw new Error('From Date cannot be after To Date.');
  }

  const offset = getTimezoneOffsetString(tz);
  const startTime = new Date(`${fromDate}T00:00:00${offset}`);
  const endTime = new Date(`${toDate}T23:59:59.999${offset}`);

  if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime())) {
    throw new Error('Invalid date format. Use YYYY-MM-DD.');
  }

  return { fromDate, toDate, startTime, endTime, offset };
}

export class NotificationController {
  static async getOwnerNotifications(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const userId = String((req as any).user?.userId || '');
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));

      const restObjId = new mongoose.Types.ObjectId(restaurantId);
      const [notifications, unreadCount] = await Promise.all([
        OwnerNotification.find({ restaurantId: restObjId })
          .sort({ createdAt: -1 })
          .limit(limit)
          .lean(),
        OwnerNotification.countDocuments({
          restaurantId: restObjId,
          readByUserIds: { $ne: userId },
        }),
      ]);

      const formatted = notifications.map((n: any) => ({
        ...n,
        isRead: Array.isArray(n.readByUserIds) && n.readByUserIds.includes(userId),
      }));

      res.status(200).json({
        success: true,
        data: {
          notifications: formatted,
          unreadCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async markNotificationRead(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const userId = String((req as any).user?.userId || '');
      const { id } = req.params;

      await OwnerNotification.updateOne(
        { _id: id, restaurantId },
        { $addToSet: { readByUserIds: userId } }
      );

      res.status(200).json({ success: true });
    } catch (error) {
      next(error);
    }
  }

  static async markAllNotificationsRead(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const userId = String((req as any).user?.userId || '');

      await OwnerNotification.updateMany(
        { restaurantId, readByUserIds: { $ne: userId } },
        { $addToSet: { readByUserIds: userId } }
      );

      res.status(200).json({ success: true });
    } catch (error) {
      next(error);
    }
  }

  static async registerDeviceToken(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const userId = String((req as any).user?.userId || '');
      const { expoPushToken, platform, deviceName } = req.body;

      if (!expoPushToken || typeof expoPushToken !== 'string') {
        return res.status(400).json({ success: false, message: 'expoPushToken is required' });
      }

      const tokenDoc = await OwnerDeviceToken.findOneAndUpdate(
        { userId, restaurantId, expoPushToken: expoPushToken.trim() },
        {
          $set: {
            platform: platform || 'unknown',
            deviceName: deviceName || 'Owner Device',
            isActive: true,
            lastSeenAt: new Date(),
          },
        },
        { upsert: true, returnDocument: 'after' }
      );

      res.status(200).json({ success: true, data: tokenDoc });
    } catch (error) {
      next(error);
    }
  }

  static async unregisterDeviceToken(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const userId = String((req as any).user?.userId || '');
      const { expoPushToken } = req.body;

      if (expoPushToken) {
        await OwnerDeviceToken.updateMany(
          { userId, restaurantId, expoPushToken: String(expoPushToken).trim() },
          { $set: { isActive: false, lastSeenAt: new Date() } }
        );
      }

      res.status(200).json({ success: true });
    } catch (error) {
      next(error);
    }
  }

  static async sendTestAppNotification(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const restaurant = await Restaurant.findById(restaurantId);
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Restaurant not found' });
      }

      const requestedShift = String(req.body?.shift || 'SHIFT_1').toUpperCase();
      const tz = restaurant.timezone || 'Asia/Kolkata';
      const localDateStr = new Date().toLocaleDateString('en-CA', { timeZone: tz });
      const settings = restaurant.notificationSettings || {};

      let startTime: Date;
      let endTime: Date;
      let shiftLabel: string;

      if (requestedShift === 'SHIFT_2') {
        const s2Start = settings.shift2StartTime || '23:31';
        const s2End = settings.shift2EndTime || '09:59';
        const range = calculateShiftRange(localDateStr, s2Start, s2End, s2Start > s2End, tz);
        startTime = range.startTime;
        endTime = range.endTime;
        shiftLabel = `Shift 2 (${s2Start} - ${s2End})`;
      } else {
        const s1Start = settings.shift1StartTime || '10:00';
        const s1End = settings.shift1EndTime || '23:30';
        const range = calculateShiftRange(localDateStr, s1Start, s1End, s1Start > s1End, tz);
        startTime = range.startTime;
        endTime = range.endTime;
        shiftLabel = `Shift 1 (${s1Start} - ${s1End})`;
      }

      const result = await sendRestaurantShiftReport({
        restaurant,
        shiftLabel,
        startTime,
        endTime,
        isTest: true,
        forceChannel: 'APP',
        isShift2: requestedShift === 'SHIFT_2',
        shiftKey: requestedShift === 'SHIFT_2' ? 'SHIFT_2' : 'SHIFT_1',
        cycleDate: localDateStr,
      });

      res.status(200).json({ success: true, message: result.message });
    } catch (error) {
      next(error);
    }
  }

  static async getOwnerDashboard(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const restaurant = await Restaurant.findById(restaurantId).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Restaurant not found' });
      }

      const tz = restaurant.timezone || 'Asia/Kolkata';
      const offset = getTimezoneOffsetString(tz);
      const now = new Date();
      const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz });
      const todayStart = new Date(`${todayStr}T00:00:00${offset}`);

      const sevenDaysAnchor = new Date(`${todayStr}T12:00:00${offset}`);
      sevenDaysAnchor.setDate(sevenDaysAnchor.getDate() - 6);
      const sevenDaysStartStr = sevenDaysAnchor.toLocaleDateString('en-CA', { timeZone: tz });
      const sevenDaysStart = new Date(`${sevenDaysStartStr}T00:00:00${offset}`);

      const { DrinkItem } = await import('../drinks/drink.model');
      const { Table, TableStatus } = await import('../tables/table.model');

      const restObjId = new mongoose.Types.ObjectId(restaurantId);

      const [drinks, ingredients, todayData, weeklyAggregate, activeOrdersCount, occupiedTablesCount] = await Promise.all([
        DrinkItem.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).sort({ category: 1, name: 1 }).lean(),
        Ingredient.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).sort({ name: 1 }).lean(),
        fetchPeriodData(restObjId, todayStart, now, []),
        Order.aggregate([
          {
            $match: {
              restaurantId: restObjId,
              createdAt: { $gte: sevenDaysStart, $lte: now },
              paymentStatus: PaymentStatus.PAID,
              orderStatus: { $ne: OrderStatus.CANCELLED },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: offset },
              },
              totalSales: { $sum: '$total' },
              ordersCount: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ]),
        Order.countDocuments({
          restaurantId: restObjId,
          orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] },
        }),
        Table.countDocuments({
          restaurantId: restObjId,
          isActive: true,
          status: TableStatus.OCCUPIED,
        }),
      ]);

      // Re-run today's drinks movement with loaded drinks catalog
      const todayFull = await fetchPeriodData(restObjId, todayStart, now, drinks);

      let totalDrinkUnitsInStock = 0;
      let drinksValuationSP = 0;
      let drinksValuationCP = 0;
      let outOfStockDrinksCount = 0;
      let lowStockDrinksCount = 0;

      const drinksStockItems = drinks.map((d: any) => {
        const stock = Number(d.currentStock || 0);
        const sp = Number(d.price || 0);
        const cp = Number(d.cost || 0);
        const minStock = Number(d.minStock ?? 4);
        const shiftLog = todayFull.drinkSoldMap.get(d._id.toString()) || { soldQty: 0, restockedQty: 0 };

        totalDrinkUnitsInStock += stock;
        drinksValuationSP += stock * sp;
        drinksValuationCP += stock * cp;
        if (stock <= 0) outOfStockDrinksCount++;
        else if (stock <= minStock) lowStockDrinksCount++;

        return {
          _id: d._id,
          name: d.name,
          category: d.category || 'Drinks',
          currentStock: stock,
          minStock,
          unit: d.unit || 'bottle',
          sellingPrice: sp,
          costPrice: cp,
          soldToday: shiftLog.soldQty,
          restockedToday: shiftLog.restockedQty,
          status: stock <= 0 ? 'OUT_OF_STOCK' : stock <= minStock ? 'LOW' : 'OK',
        };
      });

      let lowStockIngredientsCount = 0;
      let outOfStockIngredientsCount = 0;
      const ingredientStockItems = ingredients.map((ing: any) => {
        const currentStock = Number(ing.currentStock || 0);
        const minimumStock = Number(ing.minimumStock || 0);
        if (currentStock <= 0) outOfStockIngredientsCount++;
        else if (currentStock <= minimumStock) lowStockIngredientsCount++;

        return {
          _id: ing._id,
          name: ing.name,
          currentStock,
          minimumStock,
          unit: ing.unit || 'unit',
          status: currentStock <= 0 ? 'OUT_OF_STOCK' : currentStock <= minimumStock ? 'LOW' : 'OK',
        };
      });

      // Build complete 7-day trend array
      const weeklyMap = new Map<string, { totalSales: number; ordersCount: number }>(
        weeklyAggregate.map((w: any) => [w._id, { totalSales: Number(w.totalSales || 0), ordersCount: Number(w.ordersCount || 0) }])
      );
      const sevenDayTrend: Array<{ date: string; label: string; totalSales: number; ordersCount: number }> = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(`${sevenDaysStartStr}T12:00:00${offset}`);
        d.setDate(d.getDate() + i);
        const dateStr = d.toLocaleDateString('en-CA', { timeZone: tz });
        const label = d.toLocaleDateString('en-IN', { timeZone: tz, weekday: 'short' });
        const stats = weeklyMap.get(dateStr) || { totalSales: 0, ordersCount: 0 };
        sevenDayTrend.push({
          date: dateStr,
          label,
          totalSales: Number(stats.totalSales.toFixed(2)),
          ordersCount: stats.ordersCount,
        });
      }

      res.status(200).json({
        success: true,
        data: {
          restaurant: {
            _id: restaurant._id,
            name: restaurant.name,
            timezone: tz,
            currency: restaurant.currency || 'INR',
          },
          live: {
            activeOrdersCount,
            occupiedTablesCount,
          },
          todaySales: todayFull.sales,
          topDishes: todayFull.topDishes,
          drinksFinancials: todayFull.drinks,
          sevenDayTrend,
          stock: {
            drinks: {
              totalItems: drinks.length,
              totalUnits: totalDrinkUnitsInStock,
              valuationSP: Number(drinksValuationSP.toFixed(2)),
              valuationCP: Number(drinksValuationCP.toFixed(2)),
              outOfStockCount: outOfStockDrinksCount,
              lowStockCount: lowStockDrinksCount,
              items: drinksStockItems,
            },
            ingredients: {
              totalItems: ingredients.length,
              outOfStockCount: outOfStockIngredientsCount,
              lowStockCount: lowStockIngredientsCount,
              items: ingredientStockItems,
            },
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getCustomDateRangeReport(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurantId = req.tenantId as string;
      const restaurant = await Restaurant.findById(restaurantId).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Restaurant not found' });
      }

      const tz = restaurant.timezone || 'Asia/Kolkata';
      const { fromDate, toDate, startTime, endTime, offset } = parseCustomDateRange(
        req.query.fromDate,
        req.query.toDate,
        tz
      );

      const { DrinkItem } = await import('../drinks/drink.model');
      const restObjId = new mongoose.Types.ObjectId(restaurantId);

      const [drinks, ingredients, dailyBreakdown] = await Promise.all([
        DrinkItem.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).sort({ category: 1, name: 1 }).lean(),
        Ingredient.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).sort({ name: 1 }).lean(),
        Order.aggregate([
          {
            $match: {
              restaurantId: restObjId,
              createdAt: { $gte: startTime, $lte: endTime },
              paymentStatus: PaymentStatus.PAID,
              orderStatus: { $ne: OrderStatus.CANCELLED },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: offset },
              },
              totalSales: { $sum: '$total' },
              ordersCount: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ]),
      ]);

      const periodData = await fetchPeriodData(restObjId, startTime, endTime, drinks);

      res.status(200).json({
        success: true,
        data: {
          restaurantName: restaurant.name,
          fromDate,
          toDate,
          sales: periodData.sales,
          topDishes: periodData.topDishes,
          drinks: periodData.drinks,
          dailyBreakdown: dailyBreakdown.map((d: any) => ({
            date: d._id,
            totalSales: Number((d.totalSales || 0).toFixed(2)),
            ordersCount: d.ordersCount || 0,
          })),
          drinksStockCount: drinks.length,
          ingredientsCount: ingredients.length,
        },
      });
    } catch (error: any) {
      if (error?.message?.includes('Date')) {
        return res.status(400).json({ success: false, message: error.message });
      }
      next(error);
    }
  }

  static async downloadCustomDateRangeReportPdf(req: Request, res: Response, next: NextFunction) {
    let tempPdfPath = '';
    try {
      const restaurantId = req.tenantId as string;
      const restaurant = await Restaurant.findById(restaurantId).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Restaurant not found' });
      }

      const tz = restaurant.timezone || 'Asia/Kolkata';
      const { fromDate, toDate, startTime, endTime } = parseCustomDateRange(
        req.query.fromDate,
        req.query.toDate,
        tz
      );

      const { DrinkItem } = await import('../drinks/drink.model');
      const restObjId = new mongoose.Types.ObjectId(restaurantId);

      const [drinks, ingredients] = await Promise.all([
        DrinkItem.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).sort({ category: 1, name: 1 }).lean(),
        Ingredient.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).sort({ name: 1 }).lean(),
      ]);

      const periodData = await fetchPeriodData(restObjId, startTime, endTime, drinks);

      let totalDrinkUnitsInStock = 0;
      const drinksInventory = drinks.map((d: any) => {
        const log = periodData.drinkSoldMap.get(d._id.toString()) || { soldQty: 0, restockedQty: 0 };
        const stock = Number(d.currentStock || 0);
        const sp = Number(d.price || 0);
        const cp = Number(d.cost || 0);
        totalDrinkUnitsInStock += stock;
        return {
          name: d.name,
          category: d.category || 'Drinks',
          currentStock: stock,
          unit: d.unit || 'bottle',
          sold: log.soldQty,
          restocked: log.restockedQty,
          costPrice: cp,
          sellingPrice: sp,
          revenue: log.soldQty * sp,
          cost: log.soldQty * cp,
          profit: log.soldQty * (sp - cp),
        };
      });

      const reportData: ReportData = {
        restaurantName: restaurant.name,
        shiftTitle: `Custom Date Range Sales & Stock Report`,
        date: `${fromDate} to ${toDate}`,
        sales: {
          total: periodData.sales.totalSales,
          cash: periodData.sales.cash,
          card: periodData.sales.card,
          upi: periodData.sales.upi,
          online: periodData.sales.onlinePayment,
          other: periodData.sales.otherPayment,
          discounts: periodData.sales.totalDiscounts,
          taxes: periodData.sales.totalTaxes,
          onlineOrders: periodData.sales.onlineOrdersCount,
          posOrders: periodData.sales.posOrdersCount,
          avgOrderValue: periodData.sales.avgOrderValue,
        },
        topDishes: periodData.topDishes.map((td) => ({ name: td.name, qty: td.qty, total: td.revenue })),
        drinksSummary: {
          totalSoldUnits: periodData.drinks.totalSoldUnits,
          totalRestockedUnits: periodData.drinks.totalRestockedUnits,
          totalRevenue: periodData.drinks.totalDrinksRevenue,
          totalCost: periodData.drinks.totalDrinksCost,
          totalProfit: periodData.drinks.totalDrinksProfit,
          margin: periodData.drinks.drinksMargin,
          totalStockUnits: totalDrinkUnitsInStock,
        },
        drinksInventory,
        inventory: ingredients.map((ing: any) => ({
          name: ing.name,
          quantity: Number(ing.currentStock || 0),
          unit: ing.unit || 'unit',
        })),
      };

      const fileName = `RestoPilot-Report-${fromDate}-to-${toDate}.pdf`;
      tempPdfPath = path.join(os.tmpdir(), `custom-report-${restaurant._id}-${Date.now()}.pdf`);

      await PdfService.generateDailyReport(reportData, tempPdfPath);
      const pdfBuffer = fs.readFileSync(tempPdfPath);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('Content-Length', pdfBuffer.length);
      return res.status(200).send(pdfBuffer);
    } catch (error: any) {
      if (error?.message?.includes('Date')) {
        return res.status(400).json({ success: false, message: error.message });
      }
      next(error);
    } finally {
      if (tempPdfPath && fs.existsSync(tempPdfPath)) {
        try {
          fs.unlinkSync(tempPdfPath);
        } catch {}
      }
    }
  }
}
