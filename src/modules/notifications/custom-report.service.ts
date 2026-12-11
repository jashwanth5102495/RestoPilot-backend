import mongoose from 'mongoose';
import { Order, OrderStatus, PaymentStatus } from '../orders/order.model';
import { Dish } from '../dishes/dish.model';
import { Category } from '../categories/category.model';
import { DrinkItem, DrinkStockLog } from '../drinks/drink.model';
import { Ingredient } from '../ingredients/ingredient.model';
import { getTimezoneOffsetString } from './cron.service';

export interface HourlyBucket {
  hour: number; // 0..23
  label: string;
  orders: number;
  revenue: number;
  foodRevenue: number;
  drinksRevenue: number;
}

export interface CategoryBreakdownItem {
  category: string;
  revenue: number;
  qty: number;
  percentage: number;
}

export interface RankedItemSummary {
  name: string;
  type: 'FOOD' | 'DRINK';
  category: string;
  qty: number;
  revenue: number;
}

export interface DailyVisualReport {
  date: string; // YYYY-MM-DD
  displayDate: string; // 01 Dec 2026
  weekday: string; // Tuesday
  totalOrders: number;
  completedOrders: number;
  cancelledOrders: number;
  pendingOrders: number;
  completionRate: number;
  foodSales: number;
  drinksSales: number;
  totalSales: number;
  avgOrderValue: number;
  discounts: number;
  taxes: number;
  cash: number;
  upi: number;
  card: number;
  online: number;
  other: number;
  posOrders: number;
  onlineOrders: number;
  drinksUnitsSold: number;
  drinksRestockedUnits: number;
  drinksCost: number;
  drinksProfit: number;
  hourly: HourlyBucket[];
  topItems: RankedItemSummary[];
  topFoodItems: RankedItemSummary[];
  topDrinkItems: RankedItemSummary[];
  categories: CategoryBreakdownItem[];
  trailing7Days: Array<{ date: string; shortLabel: string; revenue: number; foodSales: number; drinksSales: number }>;
}

export interface VisualCustomReportData {
  restaurantName: string;
  fromDate: string;
  toDate: string;
  isSingleDay: boolean;
  totalDays: number;
  overall: {
    totalOrders: number;
    completedOrders: number;
    cancelledOrders: number;
    pendingOrders: number;
    completionRate: number;
    foodSales: number;
    drinksSales: number;
    totalSales: number;
    avgOrderValue: number;
    dailyAvgSales: number;
    discounts: number;
    taxes: number;
    cash: number;
    upi: number;
    card: number;
    online: number;
    other: number;
    posOrders: number;
    onlineOrders: number;
    drinksUnitsSold: number;
    drinksRestockedUnits: number;
    drinksRevenueFromStock: number;
    drinksCost: number;
    drinksProfit: number;
    drinksMargin: number;
    totalDrinkUnitsInStock: number;
    hourly: HourlyBucket[];
    topItems: RankedItemSummary[];
    topFoodItems: RankedItemSummary[];
    topDrinkItems: RankedItemSummary[];
    categories: CategoryBreakdownItem[];
  };
  days: DailyVisualReport[];
  drinksInventory: Array<{
    name: string;
    category: string;
    currentStock: number;
    unit: string;
    sold: number;
    restocked: number;
    costPrice: number;
    sellingPrice: number;
    revenue: number;
    cost: number;
    profit: number;
  }>;
  ingredientsCount: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function enumerateDateStrings(fromDate: string, toDate: string): string[] {
  const result: string[] = [];
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const [ty, tm, td] = toDate.split('-').map(Number);
  const cursor = new Date(Date.UTC(fy, fm - 1, fd, 12, 0, 0));
  const end = new Date(Date.UTC(ty, tm - 1, td, 12, 0, 0));

  while (cursor.getTime() <= end.getTime()) {
    const y = cursor.getUTCFullYear();
    const m = pad2(cursor.getUTCMonth() + 1);
    const d = pad2(cursor.getUTCDate());
    result.push(`${y}-${m}-${d}`);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return result;
}

function shiftDateStr(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function formatDisplayDate(dateStr: string): { displayDate: string; weekday: string; shortLabel: string } {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const mon = months[dt.getUTCMonth()];
  const dayPadded = pad2(d);
  return {
    displayDate: `${dayPadded} ${mon} ${y}`,
    weekday: weekdays[dt.getUTCDay()],
    shortLabel: `${dayPadded} ${mon}`,
  };
}

function formatHourLabel(hour: number): string {
  if (hour === 0) return '12 AM';
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return '12 PM';
  return `${hour - 12} PM`;
}

function getLocalDateAndHour(dateValue: Date, tz: string): { dateStr: string; hour: number } {
  const d = new Date(dateValue);
  const dateStr = d.toLocaleDateString('en-CA', { timeZone: tz });
  const hourStr = d.toLocaleString('en-US', { timeZone: tz, hour: '2-digit', hour12: false });
  let hour = parseInt(hourStr, 10);
  if (Number.isNaN(hour) || hour === 24) hour = 0;
  return { dateStr, hour: Math.max(0, Math.min(23, hour)) };
}

interface DayAccumulator {
  totalOrders: number;
  completedOrders: number;
  cancelledOrders: number;
  pendingOrders: number;
  foodSales: number;
  drinksSales: number;
  totalSales: number;
  discounts: number;
  taxes: number;
  cash: number;
  upi: number;
  card: number;
  online: number;
  other: number;
  posOrders: number;
  onlineOrders: number;
  drinksUnitsSold: number;
  drinksRestockedUnits: number;
  drinksCost: number;
  drinksRevenueFromLogs: number;
  hourlyMap: Map<number, { orders: number; revenue: number; foodRevenue: number; drinksRevenue: number }>;
  itemMap: Map<string, { name: string; type: 'FOOD' | 'DRINK'; category: string; qty: number; revenue: number }>;
  catMap: Map<string, { revenue: number; qty: number }>;
}

function createEmptyAccumulator(): DayAccumulator {
  return {
    totalOrders: 0,
    completedOrders: 0,
    cancelledOrders: 0,
    pendingOrders: 0,
    foodSales: 0,
    drinksSales: 0,
    totalSales: 0,
    discounts: 0,
    taxes: 0,
    cash: 0,
    upi: 0,
    card: 0,
    online: 0,
    other: 0,
    posOrders: 0,
    onlineOrders: 0,
    drinksUnitsSold: 0,
    drinksRestockedUnits: 0,
    drinksCost: 0,
    drinksRevenueFromLogs: 0,
    hourlyMap: new Map(),
    itemMap: new Map(),
    catMap: new Map(),
  };
}

function finalizeBuckets(acc: DayAccumulator): {
  hourly: HourlyBucket[];
  topItems: RankedItemSummary[];
  topFoodItems: RankedItemSummary[];
  topDrinkItems: RankedItemSummary[];
  categories: CategoryBreakdownItem[];
} {
  // Show active window 8 AM to 11 PM (expand earlier/later if orders occurred outside)
  let minHour = 8;
  let maxHour = 23;
  for (const h of acc.hourlyMap.keys()) {
    if (h < minHour) minHour = h;
    if (h > maxHour) maxHour = h;
  }

  const hourly: HourlyBucket[] = [];
  for (let h = minHour; h <= maxHour; h++) {
    const slot = acc.hourlyMap.get(h) || { orders: 0, revenue: 0, foodRevenue: 0, drinksRevenue: 0 };
    hourly.push({
      hour: h,
      label: formatHourLabel(h),
      orders: slot.orders,
      revenue: Number(slot.revenue.toFixed(2)),
      foodRevenue: Number(slot.foodRevenue.toFixed(2)),
      drinksRevenue: Number(slot.drinksRevenue.toFixed(2)),
    });
  }

  const allItems = Array.from(acc.itemMap.values()).sort((a, b) => b.revenue - a.revenue || b.qty - a.qty);
  const topItems = allItems.slice(0, 8).map((x) => ({
    ...x,
    revenue: Number(x.revenue.toFixed(2)),
  }));
  const topFoodItems = allItems
    .filter((x) => x.type === 'FOOD')
    .slice(0, 8)
    .map((x) => ({ ...x, revenue: Number(x.revenue.toFixed(2)) }));
  const topDrinkItems = allItems
    .filter((x) => x.type === 'DRINK')
    .slice(0, 8)
    .map((x) => ({ ...x, revenue: Number(x.revenue.toFixed(2)) }));

  const catList = Array.from(acc.catMap.entries())
    .map(([category, val]) => ({ category, revenue: val.revenue, qty: val.qty }))
    .sort((a, b) => b.revenue - a.revenue);
  const totalCatRev = catList.reduce((sum, c) => sum + c.revenue, 0);

  const categories: CategoryBreakdownItem[] = catList.slice(0, 6).map((c) => ({
    category: c.category,
    revenue: Number(c.revenue.toFixed(2)),
    qty: c.qty,
    percentage: totalCatRev > 0 ? Number(((c.revenue / totalCatRev) * 100).toFixed(1)) : 0,
  }));

  return { hourly, topItems, topFoodItems, topDrinkItems, categories };
}

export async function buildCustomDateRangeReportData(
  restaurant: any,
  fromDate: string,
  toDate: string
): Promise<VisualCustomReportData> {
  const tz = restaurant.timezone || 'Asia/Kolkata';
  const offset = getTimezoneOffsetString(tz);
  const restObjId = new mongoose.Types.ObjectId(String(restaurant._id));

  // Include 6 prior days so every daily page has real 7-day rolling revenue trend context
  const extendedStartStr = shiftDateStr(fromDate, -6);
  const extendedStartTime = new Date(`${extendedStartStr}T00:00:00${offset}`);
  const rangeStartTime = new Date(`${fromDate}T00:00:00${offset}`);
  const rangeEndTime = new Date(`${toDate}T23:59:59.999${offset}`);

  const [drinks, dishes, categoriesDocs, ingredients, orders, drinkLogs] = await Promise.all([
    DrinkItem.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).sort({ category: 1, name: 1 }).lean(),
    Dish.find({ restaurantId: restObjId }).select('_id name categoryId').lean(),
    Category.find({ restaurantId: restObjId }).select('_id name').lean(),
    Ingredient.find({ restaurantId: restObjId, isDeleted: { $ne: true } }).select('_id name currentStock unit').lean(),
    Order.find({
      restaurantId: restObjId,
      isDeleted: { $ne: true },
      createdAt: { $gte: extendedStartTime, $lte: rangeEndTime },
    })
      .select(
        'orderNumber items subtotal discount tax total paymentMethod paymentStatus orderStatus orderSource orderActivity createdAt'
      )
      .lean(),
    DrinkStockLog.find({
      restaurantId: restObjId,
      createdAt: { $gte: rangeStartTime, $lte: rangeEndTime },
    })
      .select('drinkId drinkName type quantityChange createdAt')
      .lean(),
  ]);

  const catNameById = new Map<string, string>(
    categoriesDocs.map((c: any) => [c._id.toString(), String(c.name || 'Food')])
  );
  const dishCategoryById = new Map<string, string>();
  dishes.forEach((d: any) => {
    const cName = d.categoryId ? catNameById.get(d.categoryId.toString()) || 'Food' : 'Food';
    dishCategoryById.set(d._id.toString(), cName);
  });

  const drinkById = new Map<string, any>();
  const drinkNameSet = new Set<string>();
  drinks.forEach((d: any) => {
    drinkById.set(d._id.toString(), d);
    if (d.name) drinkNameSet.add(String(d.name).trim().toLowerCase());
  });

  const daysList = enumerateDateStrings(fromDate, toDate);
  const dayAccMap = new Map<string, DayAccumulator>();
  daysList.forEach((d) => dayAccMap.set(d, createEmptyAccumulator()));

  const trailingTotalsMap = new Map<string, { revenue: number; foodSales: number; drinksSales: number }>();
  const overallAcc = createEmptyAccumulator();
  const drinkLogTotals = new Map<string, { soldQty: number; restockedQty: number }>();

  for (const order of orders) {
    const createdAt = new Date(order.createdAt);
    const { dateStr, hour } = getLocalDateAndHour(createdAt, tz);
    const inTargetRange = dateStr >= fromDate && dateStr <= toDate;
    const isCancelled = order.orderStatus === OrderStatus.CANCELLED;
    const isPaid = order.paymentStatus === PaymentStatus.PAID;

    const targetAccumulators: DayAccumulator[] = [];
    if (inTargetRange) {
      overallAcc.totalOrders += 1;
      const dayAcc = dayAccMap.get(dateStr);
      if (dayAcc) {
        dayAcc.totalOrders += 1;
        targetAccumulators.push(dayAcc);
      }
      targetAccumulators.push(overallAcc);

      for (const acc of targetAccumulators) {
        if (isCancelled) acc.cancelledOrders += 1;
        else if (order.orderStatus === OrderStatus.COMPLETED || isPaid) acc.completedOrders += 1;
        else acc.pendingOrders += 1;
      }
    }

    // Only count PAID & non-cancelled orders towards sales revenue
    if (isCancelled || !isPaid) continue;

    const orderTotal = Number(order.total || 0);
    const isDrinksOrderByActivity =
      Array.isArray(order.orderActivity) &&
      order.orderActivity.some((a: any) => a?.action === 'DRINKS_BILL_GENERATED');
    const isDrinksOrderByNumber = String(order.orderNumber || '').startsWith('DRK-');

    const items = Array.isArray(order.items) ? order.items : [];
    const itemsLineSum = items.reduce((s: number, it: any) => s + Number(it.lineTotal || 0), 0);

    let orderFoodSales = 0;
    let orderDrinksSales = 0;

    if (items.length === 0) {
      if (isDrinksOrderByActivity || isDrinksOrderByNumber) orderDrinksSales = orderTotal;
      else orderFoodSales = orderTotal;
    } else {
      let rawFood = 0;
      let rawDrinks = 0;
      for (const it of items) {
        const dId = it.dishId ? String(it.dishId) : '';
        const dName = String(it.dishName || '').trim().toLowerCase();
        const isDrinkItem =
          isDrinksOrderByActivity ||
          isDrinksOrderByNumber ||
          drinkById.has(dId) ||
          drinkNameSet.has(dName);
        const lineAmt = Number(it.lineTotal || Number(it.unitPrice || 0) * Number(it.quantity || 1));
        if (isDrinkItem) rawDrinks += lineAmt;
        else rawFood += lineAmt;
      }

      if (rawFood + rawDrinks > 0) {
        orderFoodSales = orderTotal * (rawFood / (rawFood + rawDrinks));
        orderDrinksSales = orderTotal - orderFoodSales;
      } else if (isDrinksOrderByActivity || isDrinksOrderByNumber) {
        orderDrinksSales = orderTotal;
      } else {
        orderFoodSales = orderTotal;
      }
    }

    // Store trailing day total (including up to 6 days prior to fromDate)
    const trSlot = trailingTotalsMap.get(dateStr) || { revenue: 0, foodSales: 0, drinksSales: 0 };
    trSlot.revenue += orderTotal;
    trSlot.foodSales += orderFoodSales;
    trSlot.drinksSales += orderDrinksSales;
    trailingTotalsMap.set(dateStr, trSlot);

    if (!inTargetRange) continue;

    const method = String(order.paymentMethod || '').toUpperCase();
    const isOnlineSource = order.orderSource === 'ONLINE' || (order as any).orderSource === 'TABLE_QR';

    for (const acc of targetAccumulators) {
      acc.totalSales += orderTotal;
      acc.foodSales += orderFoodSales;
      acc.drinksSales += orderDrinksSales;
      acc.discounts += Number(order.discount || 0);
      acc.taxes += Number(order.tax || 0);

      if (method === 'CASH') acc.cash += orderTotal;
      else if (method === 'CARD') acc.card += orderTotal;
      else if (method === 'UPI') acc.upi += orderTotal;
      else if (method === 'ONLINE') acc.online += orderTotal;
      else acc.other += orderTotal;

      if (isOnlineSource) acc.onlineOrders += 1;
      else acc.posOrders += 1;

      const hr = acc.hourlyMap.get(hour) || { orders: 0, revenue: 0, foodRevenue: 0, drinksRevenue: 0 };
      hr.orders += 1;
      hr.revenue += orderTotal;
      hr.foodRevenue += orderFoodSales;
      hr.drinksRevenue += orderDrinksSales;
      acc.hourlyMap.set(hour, hr);

      for (const it of items) {
        const dId = it.dishId ? String(it.dishId) : '';
        const itemName = String(it.dishName || 'Item').trim() || 'Item';
        const qty = Number(it.quantity || 1);
        const rawLine = Number(it.lineTotal || Number(it.unitPrice || 0) * qty);
        // Attribute proportional net total when itemsLineSum > 0 so category sum ~ totalSales
        const scaledRevenue = itemsLineSum > 0 ? orderTotal * (rawLine / itemsLineSum) : rawLine;

        const isDrinkItem =
          isDrinksOrderByActivity ||
          isDrinksOrderByNumber ||
          drinkById.has(dId) ||
          drinkNameSet.has(itemName.toLowerCase());

        const itemType: 'FOOD' | 'DRINK' = isDrinkItem ? 'DRINK' : 'FOOD';
        const drinkDoc = drinkById.get(dId);
        const category = isDrinkItem
          ? `Drinks (${drinkDoc?.category || 'Beverages'})`
          : dishCategoryById.get(dId) || 'Food';

        const key = `${itemType}:${itemName.toLowerCase()}`;
        const prev = acc.itemMap.get(key) || { name: itemName, type: itemType, category, qty: 0, revenue: 0 };
        prev.qty += qty;
        prev.revenue += scaledRevenue;
        acc.itemMap.set(key, prev);

        const catKey = isDrinkItem ? 'Beverages & Drinks' : (dishCategoryById.get(dId) || 'Food');
        const prevCat = acc.catMap.get(catKey) || { revenue: 0, qty: 0 };
        prevCat.revenue += scaledRevenue;
        prevCat.qty += qty;
        acc.catMap.set(catKey, prevCat);
      }
    }
  }

  // Process drink stock logs within [fromDate..toDate] for per-day & overall drinks cost/profit & restock
  for (const log of drinkLogs) {
    const { dateStr } = getLocalDateAndHour(new Date(log.createdAt), tz);
    if (dateStr < fromDate || dateStr > toDate) continue;

    const dId = log.drinkId ? String(log.drinkId) : '';
    const drinkDoc = drinkById.get(dId);
    const sp = Number(drinkDoc?.price || 0);
    const cp = Number(drinkDoc?.cost || 0);

    const dayAcc = dayAccMap.get(dateStr);
    if (log.type === 'SALE') {
      const units = Math.abs(Number(log.quantityChange || 0));
      const dt = drinkLogTotals.get(dId) || { soldQty: 0, restockedQty: 0 };
      dt.soldQty += units;
      drinkLogTotals.set(dId, dt);

      overallAcc.drinksUnitsSold += units;
      overallAcc.drinksCost += units * cp;
      overallAcc.drinksRevenueFromLogs += units * sp;
      if (dayAcc) {
        dayAcc.drinksUnitsSold += units;
        dayAcc.drinksCost += units * cp;
        dayAcc.drinksRevenueFromLogs += units * sp;
      }
    } else if (log.type === 'RESTOCK') {
      const units = Math.max(0, Number(log.quantityChange || 0));
      const dt = drinkLogTotals.get(dId) || { soldQty: 0, restockedQty: 0 };
      dt.restockedQty += units;
      drinkLogTotals.set(dId, dt);

      overallAcc.drinksRestockedUnits += units;
      if (dayAcc) {
        dayAcc.drinksRestockedUnits += units;
      }
    }
  }

  let totalDrinkUnitsInStock = 0;
  const drinksInventory = drinks.map((d: any) => {
    const log = drinkLogTotals.get(d._id.toString()) || { soldQty: 0, restockedQty: 0 };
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
      revenue: Number((log.soldQty * sp).toFixed(2)),
      cost: Number((log.soldQty * cp).toFixed(2)),
      profit: Number((log.soldQty * (sp - cp)).toFixed(2)),
    };
  });

  const days: DailyVisualReport[] = daysList.map((dateStr) => {
    const acc = dayAccMap.get(dateStr) || createEmptyAccumulator();
    const { displayDate, weekday } = formatDisplayDate(dateStr);
    const paidOrdersCount = acc.posOrders + acc.onlineOrders;
    const avgOrderValue = paidOrdersCount > 0 ? acc.totalSales / paidOrdersCount : 0;
    const completionRate = acc.totalOrders > 0 ? (acc.completedOrders / acc.totalOrders) * 100 : 100;
    const drinksProfit = acc.drinksRevenueFromLogs - acc.drinksCost;
    const buckets = finalizeBuckets(acc);

    const trailing7Days: DailyVisualReport['trailing7Days'] = [];
    for (let offsetDay = -6; offsetDay <= 0; offsetDay++) {
      const td = shiftDateStr(dateStr, offsetDay);
      const tr = trailingTotalsMap.get(td) || { revenue: 0, foodSales: 0, drinksSales: 0 };
      const { shortLabel } = formatDisplayDate(td);
      trailing7Days.push({
        date: td,
        shortLabel,
        revenue: Number(tr.revenue.toFixed(2)),
        foodSales: Number(tr.foodSales.toFixed(2)),
        drinksSales: Number(tr.drinksSales.toFixed(2)),
      });
    }

    return {
      date: dateStr,
      displayDate,
      weekday,
      totalOrders: acc.totalOrders,
      completedOrders: acc.completedOrders,
      cancelledOrders: acc.cancelledOrders,
      pendingOrders: acc.pendingOrders,
      completionRate: Number(completionRate.toFixed(1)),
      foodSales: Number(acc.foodSales.toFixed(2)),
      drinksSales: Number(acc.drinksSales.toFixed(2)),
      totalSales: Number(acc.totalSales.toFixed(2)),
      avgOrderValue: Number(avgOrderValue.toFixed(2)),
      discounts: Number(acc.discounts.toFixed(2)),
      taxes: Number(acc.taxes.toFixed(2)),
      cash: Number(acc.cash.toFixed(2)),
      upi: Number(acc.upi.toFixed(2)),
      card: Number(acc.card.toFixed(2)),
      online: Number(acc.online.toFixed(2)),
      other: Number(acc.other.toFixed(2)),
      posOrders: acc.posOrders,
      onlineOrders: acc.onlineOrders,
      drinksUnitsSold: acc.drinksUnitsSold,
      drinksRestockedUnits: acc.drinksRestockedUnits,
      drinksCost: Number(acc.drinksCost.toFixed(2)),
      drinksProfit: Number(drinksProfit.toFixed(2)),
      ...buckets,
      trailing7Days,
    };
  });

  const overallPaidOrders = overallAcc.posOrders + overallAcc.onlineOrders;
  const overallAov = overallPaidOrders > 0 ? overallAcc.totalSales / overallPaidOrders : 0;
  const overallCompletionRate =
    overallAcc.totalOrders > 0 ? (overallAcc.completedOrders / overallAcc.totalOrders) * 100 : 100;
  const overallDrinksProfit = overallAcc.drinksRevenueFromLogs - overallAcc.drinksCost;
  const overallDrinksMargin =
    overallAcc.drinksRevenueFromLogs > 0 ? (overallDrinksProfit / overallAcc.drinksRevenueFromLogs) * 100 : 0;
  const overallBuckets = finalizeBuckets(overallAcc);

  return {
    restaurantName: restaurant.name || 'Restaurant',
    fromDate,
    toDate,
    isSingleDay: fromDate === toDate,
    totalDays: days.length,
    overall: {
      totalOrders: overallAcc.totalOrders,
      completedOrders: overallAcc.completedOrders,
      cancelledOrders: overallAcc.cancelledOrders,
      pendingOrders: overallAcc.pendingOrders,
      completionRate: Number(overallCompletionRate.toFixed(1)),
      foodSales: Number(overallAcc.foodSales.toFixed(2)),
      drinksSales: Number(overallAcc.drinksSales.toFixed(2)),
      totalSales: Number(overallAcc.totalSales.toFixed(2)),
      avgOrderValue: Number(overallAov.toFixed(2)),
      dailyAvgSales: Number((overallAcc.totalSales / Math.max(1, days.length)).toFixed(2)),
      discounts: Number(overallAcc.discounts.toFixed(2)),
      taxes: Number(overallAcc.taxes.toFixed(2)),
      cash: Number(overallAcc.cash.toFixed(2)),
      upi: Number(overallAcc.upi.toFixed(2)),
      card: Number(overallAcc.card.toFixed(2)),
      online: Number(overallAcc.online.toFixed(2)),
      other: Number(overallAcc.other.toFixed(2)),
      posOrders: overallAcc.posOrders,
      onlineOrders: overallAcc.onlineOrders,
      drinksUnitsSold: overallAcc.drinksUnitsSold,
      drinksRestockedUnits: overallAcc.drinksRestockedUnits,
      drinksRevenueFromStock: Number(overallAcc.drinksRevenueFromLogs.toFixed(2)),
      drinksCost: Number(overallAcc.drinksCost.toFixed(2)),
      drinksProfit: Number(overallDrinksProfit.toFixed(2)),
      drinksMargin: Number(overallDrinksMargin.toFixed(1)),
      totalDrinkUnitsInStock,
      ...overallBuckets,
    },
    days,
    drinksInventory,
    ingredientsCount: ingredients.length,
  };
}
