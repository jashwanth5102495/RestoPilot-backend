import cron from 'node-cron';
import { Restaurant } from '../restaurants/restaurant.model';
import { Order, PaymentStatus, OrderStatus } from '../orders/order.model';
import { Ingredient } from '../ingredients/ingredient.model';
import { TelegramService } from './telegram.service';
import { PdfService, ReportData, DrinkReportItem } from './pdf.service';
import os from 'os';
import path from 'path';
import fs from 'fs';

/**
 * Calculates start and end Date objects in the restaurant's timezone for a shift.
 */
export function calculateShiftRange(
  dateStr: string, // YYYY-MM-DD
  startHHmm: string, // e.g. "10:00"
  endHHmm: string, // e.g. "23:30"
  isOvernight: boolean = false,
  timeZone: string = 'Asia/Kolkata'
): { startTime: Date; endTime: Date } {
  const [sH, sM] = (startHHmm || '10:00').split(':').map((v) => v.padStart(2, '0'));
  const [eH, eM] = (endHHmm || '23:30').split(':').map((v) => v.padStart(2, '0'));

  const offset = timeZone === 'Asia/Kolkata' ? '+05:30' : '+00:00';

  let startDateStr = dateStr;
  if (isOvernight) {
    // If overnight shift, start time is on previous calendar day
    const prevDate = new Date(`${dateStr}T12:00:00${offset}`);
    prevDate.setDate(prevDate.getDate() - 1);
    startDateStr = prevDate.toLocaleDateString('en-CA', { timeZone });
  }

  // Construct exact ISO timestamp with timezone offset to prevent UTC/local clock drift
  const startTime = new Date(`${startDateStr}T${sH}:${sM}:00${offset}`);
  const endTime = new Date(`${dateStr}T${eH}:${eM}:59.999${offset}`);

  return { startTime, endTime };
}

/**
 * Helper to aggregate sales, orders, discounts, taxes, top dishes, and drinks financials (selling price, cost price, profit)
 * for any given time range.
 */
async function fetchPeriodData(restaurantId: any, startTime: Date, endTime: Date, drinks: any[]) {
  // 1. Sales by payment method
  const salesAggregate = await Order.aggregate([
    {
      $match: {
        restaurantId,
        createdAt: { $gte: startTime, $lte: endTime },
        paymentStatus: PaymentStatus.PAID,
        orderStatus: { $ne: OrderStatus.CANCELLED },
      },
    },
    {
      $group: {
        _id: '$paymentMethod',
        total: { $sum: '$total' },
        count: { $sum: 1 },
      },
    },
  ]);

  let cash = 0;
  let card = 0;
  let upi = 0;
  let onlinePayment = 0;
  let otherPayment = 0;
  let totalSales = 0;

  salesAggregate.forEach((item) => {
    const methodTotal = Number(item.total || 0);
    const method = String(item._id || '').toUpperCase();
    if (method === 'CASH') cash += methodTotal;
    else if (method === 'CARD') card += methodTotal;
    else if (method === 'UPI') upi += methodTotal;
    else if (method === 'ONLINE') onlinePayment += methodTotal;
    else otherPayment += methodTotal;
    totalSales += methodTotal;
  });

  // 2. Fetch raw orders to compute subtotal, discounts, taxes, order counts, and top selling dishes
  let onlineOrdersCount = 0;
  let posOrdersCount = 0;
  let totalDiscounts = 0;
  let totalTaxes = 0;

  const dishCounts = new Map<string, { name: string; qty: number; revenue: number }>();

  const rawOrders = await Order.find({
    restaurantId,
    createdAt: { $gte: startTime, $lte: endTime },
    paymentStatus: PaymentStatus.PAID,
    orderStatus: { $ne: OrderStatus.CANCELLED },
  }).lean();

  rawOrders.forEach((order) => {
    if (order.orderSource === 'ONLINE' || (order as any).orderSource === 'TABLE_QR') onlineOrdersCount++;
    else posOrdersCount++;

    totalDiscounts += Number(order.discount || 0);
    totalTaxes += Number(order.tax || 0);

    for (const item of (order.items || [])) {
      const name = item.dishName || 'Item';
      const existing = dishCounts.get(name) || { name, qty: 0, revenue: 0 };
      existing.qty += Number(item.quantity || 1);
      existing.revenue += Number(item.lineTotal || (item.unitPrice * (item.quantity || 1)));
      dishCounts.set(name, existing);
    }
  });

  const totalOrders = onlineOrdersCount + posOrdersCount;
  const avgOrderValue = totalOrders > 0 ? totalSales / totalOrders : 0;

  const topDishes = Array.from(dishCounts.values())
    .sort((a, b) => b.qty - a.qty)
    .slice(0, 5);

  // 3. Drinks movement & cost vs selling price profit calculations
  const { DrinkStockLog } = await import('../drinks/drink.model');
  const shiftLogs = await DrinkStockLog.find({
    restaurantId,
    createdAt: { $gte: startTime, $lte: endTime },
  }).lean();

  const drinkIdMap = new Map<string, any>();
  const drinkNameMap = new Map<string, any>();
  for (const d of drinks) {
    drinkIdMap.set(d._id.toString(), d);
    drinkNameMap.set(d.name.toLowerCase().trim(), d);
  }

  const drinkSoldMap = new Map<string, {
    drink: any;
    soldQty: number;
    restockedQty: number;
  }>();

  for (const d of drinks) {
    drinkSoldMap.set(d._id.toString(), {
      drink: d,
      soldQty: 0,
      restockedQty: 0,
    });
  }

  let totalSoldUnits = 0;
  let totalRestockedUnits = 0;

  for (const log of shiftLogs) {
    const key = log.drinkId?.toString();
    let entry = key ? drinkSoldMap.get(key) : undefined;
    if (!entry && log.drinkName) {
      const matched = drinkNameMap.get(log.drinkName.toLowerCase().trim());
      if (matched) entry = drinkSoldMap.get(matched._id.toString());
    }

    if (log.type === 'SALE') {
      const q = Math.abs(log.quantityChange);
      totalSoldUnits += q;
      if (entry) entry.soldQty += q;
    } else if (log.type === 'RESTOCK') {
      const q = Math.abs(log.quantityChange);
      totalRestockedUnits += q;
      if (entry) entry.restockedQty += q;
    }
  }

  let totalDrinksRevenue = 0;
  let totalDrinksCost = 0;
  let totalDrinksProfit = 0;

  const soldItemsList: Array<{
    name: string;
    category: string;
    soldQty: number;
    costPrice: number;
    sellingPrice: number;
    revenue: number;
    cost: number;
    profit: number;
    margin: number;
    currentStock: number;
    unit: string;
  }> = [];

  for (const item of Array.from(drinkSoldMap.values())) {
    const d = item.drink;
    const sold = item.soldQty;
    if (sold > 0) {
      const sp = Number(d.price || 0);
      const cp = Number(d.cost || 0);
      const rev = sold * sp;
      const cst = sold * cp;
      const prof = rev - cst;
      const margin = rev > 0 ? (prof / rev) * 100 : 0;

      totalDrinksRevenue += rev;
      totalDrinksCost += cst;
      totalDrinksProfit += prof;

      soldItemsList.push({
        name: d.name,
        category: d.category || 'Drinks',
        soldQty: sold,
        costPrice: cp,
        sellingPrice: sp,
        revenue: rev,
        cost: cst,
        profit: prof,
        margin,
        currentStock: Number(d.currentStock || 0),
        unit: d.unit || 'bottle',
      });
    }
  }

  soldItemsList.sort((a, b) => b.soldQty - a.soldQty);
  const drinksMargin = totalDrinksRevenue > 0 ? (totalDrinksProfit / totalDrinksRevenue) * 100 : 0;

  return {
    sales: {
      totalSales,
      cash,
      card,
      upi,
      onlinePayment,
      otherPayment,
      totalDiscounts,
      totalTaxes,
      totalOrders,
      posOrdersCount,
      onlineOrdersCount,
      avgOrderValue,
    },
    topDishes,
    drinks: {
      totalSoldUnits,
      totalRestockedUnits,
      totalDrinksRevenue,
      totalDrinksCost,
      totalDrinksProfit,
      drinksMargin,
      soldItemsList,
    },
    drinkSoldMap,
  };
}

/**
 * Core function to aggregate shift sales, complete drinks stock + movement, ingredients, generate PDF, and deliver to WhatsApp/Telegram.
 */
export async function sendRestaurantShiftReport(params: {
  restaurant: any;
  shiftLabel: string;
  startTime: Date;
  endTime: Date;
  isTest?: boolean;
  forceChannel?: 'WHATSAPP' | 'TELEGRAM';
  overrideWhatsAppPhone?: string;
  isShift2?: boolean;
}): Promise<{ success: boolean; message: string }> {
  const { restaurant, shiftLabel, startTime, endTime, isTest = false } = params;

  const settings = restaurant.notificationSettings || {};
  const channel = params.forceChannel || settings.notificationChannel || 'WHATSAPP';
  const shouldSendWhatsApp = (channel === 'WHATSAPP' || channel === 'BOTH') && Boolean(params.overrideWhatsAppPhone || settings.whatsappPhoneNumber);
  const shouldSendTelegram = (channel === 'TELEGRAM' || channel === 'BOTH') && Boolean(settings.telegramChatId);

  if (!shouldSendWhatsApp && !shouldSendTelegram) {
    throw new Error('Neither WhatsApp phone number nor Telegram Chat ID is configured for this restaurant.');
  }

  const tz = restaurant.timezone || 'Asia/Kolkata';
  const offset = tz === 'Asia/Kolkata' ? '+05:30' : '+00:00';

  // 1. Load Drinks Catalog from Drinks Tab
  const { DrinkItem } = await import('../drinks/drink.model');
  const drinks = await DrinkItem.find({
    restaurantId: restaurant._id,
    isDeleted: { $ne: true },
  }).sort({ category: 1, name: 1 }).lean();

  // 2. Fetch Period Data for Current Shift
  const shiftData = await fetchPeriodData(restaurant._id, startTime, endTime, drinks);

  // 3. Check if this is Shift 2 (Overnight Shift). If so, compute FULL DAY COMBINED TOTAL (Shift 1 + Shift 2 Combined)
  const isShift2 = params.isShift2 || shiftLabel.toLowerCase().includes('shift 2') || shiftLabel.toLowerCase().includes('shift2');

  let fullDayData: any = null;
  let fullDayDateStr = '';
  let fullDayStartTime: Date | null = null;

  if (isShift2) {
    // Shift 1 of this cycle started at shift1StartTime (e.g. 10:00) on startTime's calendar date
    const shift1StartHHmm = settings.shift1StartTime || '10:00';
    const [sH, sM] = shift1StartHHmm.split(':').map((v: string) => v.padStart(2, '0'));
    const cycleStartDateStr = startTime.toLocaleDateString('en-CA', { timeZone: tz });
    fullDayStartTime = new Date(`${cycleStartDateStr}T${sH}:${sM}:00${offset}`);

    fullDayData = await fetchPeriodData(restaurant._id, fullDayStartTime, endTime, drinks);

    const fFormatOpts: Intl.DateTimeFormatOptions = {
      timeZone: tz,
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    };
    fullDayDateStr = `${fullDayStartTime.toLocaleString('en-IN', fFormatOpts)} — ${endTime.toLocaleString('en-IN', fFormatOpts)}`;
  }

  // 4. Build Itemized Drinks Report List for PDF and Categorized Stock
  let totalDrinkUnitsInStock = 0;
  let totalInventoryValSP = 0;
  let totalInventoryValCP = 0;
  const outOfStockItems: string[] = [];
  const lowStockItems: string[] = [];
  const drinksReportList: DrinkReportItem[] = [];
  const drinksByCat = new Map<string, Array<{ name: string; stock: number; unit: string; sold: number; restocked: number; costPrice: number; sellingPrice: number }>>();

  for (const d of drinks) {
    const shiftLogData = shiftData.drinkSoldMap.get(d._id.toString()) || { soldQty: 0, restockedQty: 0 };
    const stock = Number(d.currentStock || 0);
    const sp = Number(d.price || 0);
    const cp = Number(d.cost || 0);
    const cat = d.category || 'Drinks';

    totalDrinkUnitsInStock += stock;
    totalInventoryValSP += stock * sp;
    totalInventoryValCP += stock * cp;

    if (stock <= 0) {
      outOfStockItems.push(d.name);
    } else if (stock <= 4) {
      lowStockItems.push(`${d.name} (${stock})`);
    }

    drinksReportList.push({
      name: d.name,
      category: cat,
      currentStock: stock,
      unit: d.unit || 'bottle',
      sold: shiftLogData.soldQty,
      restocked: shiftLogData.restockedQty,
      costPrice: cp,
      sellingPrice: sp,
      revenue: shiftLogData.soldQty * sp,
      cost: shiftLogData.soldQty * cp,
      profit: shiftLogData.soldQty * (sp - cp),
    });

    if (!drinksByCat.has(cat)) {
      drinksByCat.set(cat, []);
    }
    drinksByCat.get(cat)!.push({
      name: d.name,
      stock,
      unit: d.unit || 'bottle',
      sold: shiftLogData.soldQty,
      restocked: shiftLogData.restockedQty,
      costPrice: cp,
      sellingPrice: sp,
    });
  }

  // 5. Kitchen Ingredients
  const ingredients = await Ingredient.find({
    restaurantId: restaurant._id,
    isDeleted: { $ne: true },
  }).sort({ name: 1 }).lean();

  const ingredientsReportList = ingredients.map((ing) => ({
    name: ing.name,
    quantity: Number(ing.currentStock || 0),
    unit: ing.unit || 'unit',
  }));

  // Format readable dates
  const formatTimeOpts: Intl.DateTimeFormatOptions = {
    timeZone: tz,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  };
  const startStr = startTime.toLocaleString('en-IN', formatTimeOpts);
  const endStr = endTime.toLocaleString('en-IN', formatTimeOpts);

  // 6. Generate PDF Report safely
  const reportData: ReportData = {
    restaurantName: restaurant.name,
    shiftTitle: isShift2 ? `${shiftLabel} & Full Day Combined Report` : `${shiftLabel} Sales & Stock Report`,
    date: `${startStr} to ${endStr}`,
    sales: {
      total: shiftData.sales.totalSales,
      cash: shiftData.sales.cash,
      card: shiftData.sales.card,
      upi: shiftData.sales.upi,
      online: shiftData.sales.onlinePayment,
      other: shiftData.sales.otherPayment,
      discounts: shiftData.sales.totalDiscounts,
      taxes: shiftData.sales.totalTaxes,
      onlineOrders: shiftData.sales.onlineOrdersCount,
      posOrders: shiftData.sales.posOrdersCount,
      avgOrderValue: shiftData.sales.avgOrderValue,
    },
    topDishes: shiftData.topDishes.map((td) => ({ name: td.name, qty: td.qty, total: td.revenue })),
    drinksSummary: {
      totalSoldUnits: shiftData.drinks.totalSoldUnits,
      totalRestockedUnits: shiftData.drinks.totalRestockedUnits,
      totalRevenue: shiftData.drinks.totalDrinksRevenue,
      totalCost: shiftData.drinks.totalDrinksCost,
      totalProfit: shiftData.drinks.totalDrinksProfit,
      margin: shiftData.drinks.drinksMargin,
      totalStockUnits: totalDrinkUnitsInStock,
    },
    drinksInventory: drinksReportList,
    fullDaySummary: fullDayData ? {
      dateRange: fullDayDateStr,
      sales: {
        total: fullDayData.sales.totalSales,
        cash: fullDayData.sales.cash,
        card: fullDayData.sales.card,
        upi: fullDayData.sales.upi,
        online: fullDayData.sales.onlinePayment,
        other: fullDayData.sales.otherPayment,
        discounts: fullDayData.sales.totalDiscounts,
        taxes: fullDayData.sales.totalTaxes,
        totalOrders: fullDayData.sales.totalOrders,
        posOrders: fullDayData.sales.posOrdersCount,
        onlineOrders: fullDayData.sales.onlineOrdersCount,
        avgOrderValue: fullDayData.sales.avgOrderValue,
      },
      drinks: {
        soldUnits: fullDayData.drinks.totalSoldUnits,
        revenue: fullDayData.drinks.totalDrinksRevenue,
        cost: fullDayData.drinks.totalDrinksCost,
        profit: fullDayData.drinks.totalDrinksProfit,
        margin: fullDayData.drinks.drinksMargin,
      },
      topDishes: fullDayData.topDishes.map((td: any) => ({ name: td.name, qty: td.qty, total: td.revenue })),
    } : undefined,
    inventory: ingredientsReportList,
  };

  const tempDir = os.tmpdir();
  const pdfPath = path.join(tempDir, `shift-report-${restaurant._id}-${Date.now()}.pdf`);
  let pdfGenerated = false;

  try {
    await PdfService.generateDailyReport(reportData, pdfPath);
    pdfGenerated = true;
  } catch (pdfErr) {
    console.error('Failed to generate PDF, will deliver Telegram/WhatsApp text message:', pdfErr);
  }

  // 7. Build Drinks Stock & Sold Breakdown
  let drinksStockDetails = '';
  drinksByCat.forEach((items, catName) => {
    drinksStockDetails += `\n*🏷️ ${catName} (${items.length}):*\n`;
    for (const it of items) {
      let activityBadge = '';
      if (it.sold > 0) activityBadge += ` (Out: -${it.sold})`;
      if (it.restocked > 0) activityBadge += ` (In: +${it.restocked})`;

      let statusBadge = '';
      if (it.stock <= 0) statusBadge = ' ❌ *(OUT OF STOCK)*';
      else if (it.stock <= 4) statusBadge = ' ⚠️ *(LOW)*';

      drinksStockDetails += `• ${it.name}: *${it.stock} ${it.unit}* [SP: ₹${it.sellingPrice} | CP: ₹${it.costPrice}]${activityBadge}${statusBadge}\n`;
    }
  });

  // Top Dishes string for current shift
  let topDishesText = '';
  if (shiftData.topDishes.length > 0) {
    topDishesText = `*🍲 TOP 5 SELLING DISHES (This Shift):*\n` +
      shiftData.topDishes.map((d, i) => `${i + 1}. ${d.name} — *${d.qty} orders* (₹${d.revenue.toFixed(2)})`).join('\n') +
      '\n\n';
  }

  // Drinks Sold Itemized Profit Breakdown
  let drinksSoldBreakdownText = '';
  if (shiftData.drinks.soldItemsList.length > 0) {
    drinksSoldBreakdownText = `*🥂 DRINKS SOLD BREAKDOWN (Cost vs Selling Price):*\n` +
      shiftData.drinks.soldItemsList.map((it, i) =>
        `${i + 1}. *${it.name}* (${it.category}):\n` +
        `   • Sold: *${it.soldQty} ${it.unit}*\n` +
        `   • Sell Price: ₹${it.sellingPrice} | Cost Price: ₹${it.costPrice}\n` +
        `   • Revenue: ₹${it.revenue.toFixed(2)} | Cost: ₹${it.cost.toFixed(2)}\n` +
        `   • 📈 *Profit: ₹${it.profit.toFixed(2)}* (Margin: ${it.margin.toFixed(1)}%)\n` +
        `   • Remaining Stock: *${it.currentStock} ${it.unit}*`
      ).join('\n\n') +
      '\n\n';
  } else {
    drinksSoldBreakdownText = `*🥂 DRINKS SOLD:* No drinks sold during this shift window.\n\n`;
  }

  // Shift Drinks Summary Block
  const shiftDrinksSummaryText =
    `*🍾 DRINKS TAB FINANCIALS & SUMMARY:*\n` +
    `• Total Drinks Sold: *${shiftData.drinks.totalSoldUnits} units*\n` +
    `• Drinks Sales Revenue (SP): *₹${shiftData.drinks.totalDrinksRevenue.toFixed(2)}*\n` +
    `• Drinks Purchase Cost (CP): *₹${shiftData.drinks.totalDrinksCost.toFixed(2)}*\n` +
    `• 💰 *DRINKS GROSS PROFIT:* *₹${shiftData.drinks.totalDrinksProfit.toFixed(2)}* (Margin: *${shiftData.drinks.drinksMargin.toFixed(1)}%*)\n` +
    `• Restocked This Shift: *+${shiftData.drinks.totalRestockedUnits} units*\n` +
    `• Total Drinks Remaining in Stock: *${totalDrinkUnitsInStock} units*\n` +
    `• Inventory Valuation: ₹${totalInventoryValSP.toFixed(2)} (at SP) | ₹${totalInventoryValCP.toFixed(2)} (at CP)\n` +
    (outOfStockItems.length > 0 ? `❌ Out of Stock (${outOfStockItems.length}): ${outOfStockItems.join(', ')}\n` : '✅ Out of Stock: None\n') +
    (lowStockItems.length > 0 ? `⚠️ Low Stock (<5): ${lowStockItems.join(', ')}\n` : '') +
    '\n';

  // 8. Build Full Day Combined Block (for Shift 2)
  let fullDayCombinedBlock = '';
  if (isShift2 && fullDayData) {
    let fullDayTopDishesText = '';
    if (fullDayData.topDishes.length > 0) {
      fullDayTopDishesText = `*🍲 FULL DAY TOP DISHES:*\n` +
        fullDayData.topDishes.map((d: any, i: number) => `${i + 1}. ${d.name} — *${d.qty} orders* (₹${d.revenue.toFixed(2)})`).join('\n') +
        '\n\n';
    }

    fullDayCombinedBlock =
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🌟 *FULL DAY COMBINED REPORT (Shift 1 + Shift 2)*\n` +
      `📅 *Complete Cycle:* ${fullDayDateStr}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `*💰 GRAND TOTAL SALES (FULL DAY):*\n` +
      `💵 *Total Sales (Paid):* *₹${fullDayData.sales.totalSales.toFixed(2)}*\n` +
      `• Total Cash: ₹${fullDayData.sales.cash.toFixed(2)}\n` +
      `• Total UPI: ₹${fullDayData.sales.upi.toFixed(2)}\n` +
      (fullDayData.sales.onlinePayment > 0 ? `• Total Online / Gateway: ₹${fullDayData.sales.onlinePayment.toFixed(2)}\n` : '') +
      (fullDayData.sales.card > 0 ? `• Total Card: ₹${fullDayData.sales.card.toFixed(2)}\n` : '') +
      (fullDayData.sales.totalDiscounts > 0 ? `🏷️ Total Discounts: ₹${fullDayData.sales.totalDiscounts.toFixed(2)}\n` : '') +
      (fullDayData.sales.totalTaxes > 0 ? `🧾 Total Taxes (GST): ₹${fullDayData.sales.totalTaxes.toFixed(2)}\n` : '') +
      `\n*📦 FULL DAY ORDERS:*\n` +
      `• Total Orders Completed: *${fullDayData.sales.totalOrders}* (POS: ${fullDayData.sales.posOrdersCount} | Online/QR: ${fullDayData.sales.onlineOrdersCount})\n` +
      `• Overall Avg Order Value (AOV): *₹${fullDayData.sales.avgOrderValue.toFixed(2)}*\n\n` +
      fullDayTopDishesText +
      `*🍾 FULL DAY DRINKS SALES & PROFIT:*\n` +
      `• Total Drinks Sold: *${fullDayData.drinks.totalSoldUnits} units*\n` +
      `• Total Drinks Revenue (SP): *₹${fullDayData.drinks.totalDrinksRevenue.toFixed(2)}*\n` +
      `• Total Drinks Cost (CP): *₹${fullDayData.drinks.totalDrinksCost.toFixed(2)}*\n` +
      `• 💰 *FULL DAY DRINKS PROFIT:* *₹${fullDayData.drinks.totalDrinksProfit.toFixed(2)}* (Margin: *${fullDayData.drinks.drinksMargin.toFixed(1)}%*)\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
  }

  // 9. Compose Complete Main WhatsApp Message
  const mainMessage =
    `*${isTest ? '🧪 [TEST] ' : ''}📋 ${shiftLabel} Report*\n` +
    `🏠 Restaurant: *${restaurant.name}*\n` +
    `🕒 Shift Period: *${startStr} — ${endStr}*\n\n` +
    `*💰 SHIFT REVENUE & SALES:* \n` +
    `💵 Total Sales (Paid): *₹${shiftData.sales.totalSales.toFixed(2)}*\n` +
    `• Cash: ₹${shiftData.sales.cash.toFixed(2)}\n` +
    `• UPI: ₹${shiftData.sales.upi.toFixed(2)}\n` +
    (shiftData.sales.onlinePayment > 0 ? `• Online / Gateway: ₹${shiftData.sales.onlinePayment.toFixed(2)}\n` : '') +
    (shiftData.sales.card > 0 ? `• Card: ₹${shiftData.sales.card.toFixed(2)}\n` : '') +
    (shiftData.sales.otherPayment > 0 ? `• Other: ₹${shiftData.sales.otherPayment.toFixed(2)}\n` : '') +
    (shiftData.sales.totalDiscounts > 0 ? `🏷️ Discounts Given: ₹${shiftData.sales.totalDiscounts.toFixed(2)}\n` : '') +
    (shiftData.sales.totalTaxes > 0 ? `🧾 Taxes (GST): ₹${shiftData.sales.totalTaxes.toFixed(2)}\n` : '') +
    `\n*📦 SHIFT ORDERS:*\n` +
    `• Total Orders: *${shiftData.sales.totalOrders}* (POS: ${shiftData.sales.posOrdersCount} | Online/QR: ${shiftData.sales.onlineOrdersCount})\n` +
    `• Avg Order Value (AOV): *₹${shiftData.sales.avgOrderValue.toFixed(2)}*\n\n` +
    topDishesText +
    shiftDrinksSummaryText +
    fullDayCombinedBlock +
    drinksSoldBreakdownText +
    `*📋 ITEMIZED DRINKS STOCK BY CATEGORY:*${drinksStockDetails}\n` +
    (pdfGenerated
      ? `📎 Detailed shift PDF report is attached below.`
      : `⚠️ Note: PDF attachment unavailable; text report generated.`);

  // Fallback chunked summary if message exceeds 3,800 chars
  const summaryMessage =
    `*${isTest ? '🧪 [TEST] ' : ''}📋 ${shiftLabel} Report*\n` +
    `🏠 Restaurant: *${restaurant.name}*\n` +
    `🕒 Shift Period: *${startStr} — ${endStr}*\n\n` +
    `*💰 SHIFT SALES SUMMARY:*\n` +
    `💵 Total Sales (Paid): *₹${shiftData.sales.totalSales.toFixed(2)}*\n` +
    `• Cash: ₹${shiftData.sales.cash.toFixed(2)} | UPI: ₹${shiftData.sales.upi.toFixed(2)}` +
    (shiftData.sales.onlinePayment > 0 ? ` | Online: ₹${shiftData.sales.onlinePayment.toFixed(2)}` : '') +
    (shiftData.sales.card > 0 ? ` | Card: ₹${shiftData.sales.card.toFixed(2)}` : '') +
    `\n• Orders: *${shiftData.sales.totalOrders}* | AOV: *₹${shiftData.sales.avgOrderValue.toFixed(2)}*\n\n` +
    topDishesText +
    shiftDrinksSummaryText +
    fullDayCombinedBlock +
    `📎 Full PDF report attached. Itemized drinks stock list follows below...`;

  const drinksOnlyMessage =
    `*🍾 FULL DRINKS STOCK & SOLD BREAKDOWN (Drinks Tab)*\n` +
    `🏠 Restaurant: *${restaurant.name}*\n` +
    `📅 Shift: ${shiftLabel}\n\n` +
    drinksSoldBreakdownText +
    `*📋 ITEMIZED DRINKS STOCK:*${drinksStockDetails}`;

  const deliveredChannels: string[] = [];

  // A. Deliver to WhatsApp
  if (shouldSendWhatsApp) {
    try {
      const { WhatsAppService } = await import('./whatsapp.service');
      const targetPhone = params.overrideWhatsAppPhone || settings.whatsappPhoneNumber;
      if (mainMessage.length <= 3800) {
        await WhatsAppService.sendMessage(restaurant._id.toString(), targetPhone, mainMessage, pdfGenerated ? pdfPath : undefined);
      } else {
        await WhatsAppService.sendMessage(restaurant._id.toString(), targetPhone, summaryMessage, pdfGenerated ? pdfPath : undefined);
        await WhatsAppService.sendMessage(restaurant._id.toString(), targetPhone, drinksOnlyMessage);
      }
      deliveredChannels.push('WhatsApp');
    } catch (waErr: any) {
      console.error(`[WhatsApp Deliver Error] Restaurant ${restaurant._id}:`, waErr?.message || waErr);
      if (params.forceChannel === 'WHATSAPP') throw waErr;
    }
  }

  // B. Deliver to Telegram
  if (shouldSendTelegram) {
    try {
      const chatId = settings.telegramChatId;
      if (mainMessage.length <= 3800) {
        await TelegramService.sendMessage(chatId, mainMessage, pdfGenerated ? pdfPath : undefined);
      } else {
        await TelegramService.sendMessage(chatId, summaryMessage, pdfGenerated ? pdfPath : undefined);
        await TelegramService.sendMessage(chatId, drinksOnlyMessage);
      }
      deliveredChannels.push('Telegram');
    } catch (tgErr: any) {
      console.error(`[Telegram Deliver Error] Restaurant ${restaurant._id}:`, tgErr?.message || tgErr);
      if (params.forceChannel === 'TELEGRAM') throw tgErr;
    }
  }

  // Clean up temp PDF
  if (pdfGenerated && fs.existsSync(pdfPath)) {
    try {
      fs.unlinkSync(pdfPath);
    } catch {}
  }

  if (deliveredChannels.length === 0) {
    throw new Error('Failed to deliver report to configured notification channels.');
  }

  return {
    success: true,
    message: `${shiftLabel} report with full drinks stock sent successfully via ${deliveredChannels.join(' & ')}`,
  };
}

class CronService {
  // Key: restaurantId_shiftX_YYYY-MM-DD
  private sentHistory = new Map<string, boolean>();

  public start() {
    // Run every minute
    cron.schedule('* * * * *', async () => {
      try {
        const now = new Date();

        // Find all restaurants with enabled telegram notifications
        const restaurants = await Restaurant.find({
          'notificationSettings.enabled': true,
        });

        for (const restaurant of restaurants) {
          const settings = restaurant.notificationSettings;
          if (!settings?.telegramChatId && !settings?.whatsappPhoneNumber) continue;

          const tz = restaurant.timezone || 'Asia/Kolkata';

          // Current time & date in restaurant's local timezone
          let currentLocalTime = '';
          let localDateStr = '';
          try {
            const timeFormatter = new Intl.DateTimeFormat('en-GB', {
              timeZone: tz,
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            });
            currentLocalTime = timeFormatter.format(now);

            const dateFormatter = new Intl.DateTimeFormat('en-CA', {
              timeZone: tz,
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
            });
            localDateStr = dateFormatter.format(now);
          } catch {
            currentLocalTime = now.toLocaleTimeString('en-GB', {
              timeZone: 'Asia/Kolkata',
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            });
            localDateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
          }

          // -------------------------------------------------------------
          // SHIFT 1: 10:00 AM to 11:30 PM (Send at 23:30 or configured send time)
          // -------------------------------------------------------------
          const shift1Enabled = settings.shift1Enabled !== false;
          const shift1SendTime = settings.shift1SendTime || settings.scheduledTime || '23:30';
          const shift1Key = `${restaurant._id}_shift1_${localDateStr}`;

          if (shift1Enabled && currentLocalTime === shift1SendTime && !this.sentHistory.get(shift1Key)) {
            try {
              const { startTime, endTime } = calculateShiftRange(
                localDateStr,
                settings.shift1StartTime || '10:00',
                settings.shift1EndTime || '23:30',
                false,
                tz
              );

              await sendRestaurantShiftReport({
                restaurant,
                shiftLabel: 'Shift 1 (10:00 AM - 11:30 PM)',
                startTime,
                endTime,
                isTest: false,
              });

              this.sentHistory.set(shift1Key, true);
              console.log(`[Telegram Cron] Successfully sent Shift 1 report for ${restaurant.name} (${restaurant._id})`);
            } catch (err: any) {
              console.error(`[Telegram Cron] Failed Shift 1 report for ${restaurant._id}:`, err?.message || err);
            }
          }

          // -------------------------------------------------------------
          // SHIFT 2: 11:31 PM to 09:59 AM (Send at 10:00 AM or configured send time)
          // -------------------------------------------------------------
          const shift2Enabled = settings.shift2Enabled !== false;
          const shift2SendTime = settings.shift2SendTime || '10:00';
          const shift2Key = `${restaurant._id}_shift2_${localDateStr}`;

          if (shift2Enabled && currentLocalTime === shift2SendTime && !this.sentHistory.get(shift2Key)) {
            try {
              const { startTime, endTime } = calculateShiftRange(
                localDateStr,
                settings.shift2StartTime || '23:31',
                settings.shift2EndTime || '09:59',
                true,
                tz
              );

              await sendRestaurantShiftReport({
                restaurant,
                shiftLabel: 'Shift 2 (11:31 PM - 09:59 AM)',
                startTime,
                endTime,
                isTest: false,
              });

              this.sentHistory.set(shift2Key, true);
              console.log(`[Telegram Cron] Successfully sent Shift 2 report for ${restaurant.name} (${restaurant._id})`);
            } catch (err: any) {
              console.error(`[Telegram Cron] Failed Shift 2 report for ${restaurant._id}:`, err?.message || err);
            }
          }
        }
      } catch (error) {
        console.error('Error in cron job:', error);
      }
    });

    console.log('Cron jobs scheduled: Shift 1 (10:00 AM - 11:30 PM) & Shift 2 (11:31 PM - 09:59 AM) with full Drinks Stock.');
  }
}

export default new CronService();
