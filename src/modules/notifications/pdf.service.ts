import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';
import type { VisualCustomReportData } from './custom-report.service';
import { generateVisualCustomReportPdf } from './visual-report-pdf.service';

export interface DrinkReportItem {
  name: string;
  category: string;
  currentStock: number;
  unit: string;
  sold?: number;
  restocked?: number;
  costPrice?: number;
  sellingPrice?: number;
  revenue?: number;
  cost?: number;
  profit?: number;
}

export interface ReportData {
  restaurantName: string;
  date: string;
  shiftTitle?: string;
  sales: {
    total: number;
    cash: number;
    card: number;
    upi: number;
    online?: number;
    other?: number;
    discounts?: number;
    taxes?: number;
    onlineOrders: number;
    posOrders: number;
    avgOrderValue?: number;
  };
  topDishes?: Array<{
    name: string;
    qty: number;
    total: number;
  }>;
  drinksSummary?: {
    totalSoldUnits: number;
    totalRestockedUnits: number;
    totalRevenue: number;
    totalCost: number;
    totalProfit: number;
    margin: number;
    totalStockUnits: number;
  };
  drinksInventory?: DrinkReportItem[];
  fullDaySummary?: {
    dateRange: string;
    sales: {
      total: number;
      cash: number;
      card: number;
      upi: number;
      online?: number;
      other?: number;
      discounts?: number;
      taxes?: number;
      totalOrders: number;
      posOrders: number;
      onlineOrders: number;
      avgOrderValue?: number;
    };
    drinks?: {
      soldUnits: number;
      revenue: number;
      cost: number;
      profit: number;
      margin: number;
    };
    topDishes?: Array<{
      name: string;
      qty: number;
      total: number;
    }>;
  };
  inventory?: Array<{
    name: string;
    quantity: number;
    unit: string;
  }>;
}

export class PdfService {
  static generateDailyReport(data: ReportData, outputPath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({ margin: 50 });
        const stream = fs.createWriteStream(outputPath);

        doc.pipe(stream);

        // Header
        doc.fontSize(22).font('Helvetica-Bold').text(data.restaurantName, { align: 'center' });
        doc.moveDown(0.4);
        doc.fontSize(15).font('Helvetica-Bold').fillColor('#EA580C').text(data.shiftTitle || 'Sales & Inventory Report', { align: 'center' });
        doc.fontSize(11).font('Helvetica').fillColor('gray').text(`Period: ${data.date}`, { align: 'center' });
        doc.moveDown(1.5);

        // Sales Section
        doc.fillColor('black').fontSize(16).font('Helvetica-Bold').text('Shift Sales Overview');
        doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke();
        doc.moveDown(0.8);

        doc.fontSize(13).font('Helvetica');
        const drawRow = (label: string, value: string, boldVal: boolean = false) => {
          const y = doc.y;
          doc.font('Helvetica').text(label, 50, y, { continued: false });
          if (boldVal) doc.font('Helvetica-Bold');
          doc.text(value, 400, y, { align: 'right' });
          doc.font('Helvetica');
        };

        drawRow('Total Sales (Paid):', `Rs. ${data.sales.total.toFixed(2)}`, true);
        doc.moveDown(0.4);
        drawRow('Cash Payments:', `Rs. ${data.sales.cash.toFixed(2)}`);
        drawRow('UPI Payments:', `Rs. ${data.sales.upi.toFixed(2)}`);
        if (data.sales.online && data.sales.online > 0) {
          drawRow('Online / Gateway:', `Rs. ${data.sales.online.toFixed(2)}`);
        }
        drawRow('Card Payments:', `Rs. ${data.sales.card.toFixed(2)}`);
        if (data.sales.other && data.sales.other > 0) {
          drawRow('Other Payments:', `Rs. ${data.sales.other.toFixed(2)}`);
        }
        if (data.sales.discounts && data.sales.discounts > 0) {
          drawRow('Discounts Given:', `Rs. ${data.sales.discounts.toFixed(2)}`);
        }
        if (data.sales.taxes && data.sales.taxes > 0) {
          drawRow('Taxes Collected (GST):', `Rs. ${data.sales.taxes.toFixed(2)}`);
        }
        doc.moveDown(0.4);
        drawRow('POS Orders:', `${data.sales.posOrders}`);
        drawRow('Online / QR Orders:', `${data.sales.onlineOrders}`);
        drawRow('Total Orders:', `${data.sales.onlineOrders + data.sales.posOrders}`, true);
        if (data.sales.avgOrderValue) {
          drawRow('Avg Order Value (AOV):', `Rs. ${data.sales.avgOrderValue.toFixed(2)}`);
        }

        doc.moveDown(1.5);

        // Full Day Combined Section (Shift 1 + Shift 2)
        if (data.fullDaySummary) {
          doc.fillColor('#1E3A8A').fontSize(16).font('Helvetica-Bold').text('Full Day Combined Overview (Shift 1 + Shift 2)');
          doc.fontSize(10).font('Helvetica').fillColor('gray').text(`Cycle: ${data.fullDaySummary.dateRange}`);
          doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).strokeColor('#1E3A8A').stroke();
          doc.strokeColor('black');
          doc.moveDown(0.8);

          doc.fillColor('black').fontSize(12);
          drawRow('Grand Total Sales (Paid):', `Rs. ${data.fullDaySummary.sales.total.toFixed(2)}`, true);
          doc.moveDown(0.3);
          drawRow('Total Cash:', `Rs. ${data.fullDaySummary.sales.cash.toFixed(2)}`);
          drawRow('Total UPI:', `Rs. ${data.fullDaySummary.sales.upi.toFixed(2)}`);
          if (data.fullDaySummary.sales.online && data.fullDaySummary.sales.online > 0) {
            drawRow('Total Online / Gateway:', `Rs. ${data.fullDaySummary.sales.online.toFixed(2)}`);
          }
          drawRow('Total Card:', `Rs. ${data.fullDaySummary.sales.card.toFixed(2)}`);
          if (data.fullDaySummary.sales.discounts && data.fullDaySummary.sales.discounts > 0) {
            drawRow('Total Discounts Given:', `Rs. ${data.fullDaySummary.sales.discounts.toFixed(2)}`);
          }
          drawRow('Total Orders (Full Day):', `${data.fullDaySummary.sales.totalOrders}`);
          if (data.fullDaySummary.sales.avgOrderValue) {
            drawRow('Overall Avg Order Value:', `Rs. ${data.fullDaySummary.sales.avgOrderValue.toFixed(2)}`);
          }

          if (data.fullDaySummary.drinks) {
            doc.moveDown(0.4);
            drawRow('Full Day Drinks Sold:', `${data.fullDaySummary.drinks.soldUnits} units`);
            drawRow('Full Day Drinks Sales (SP):', `Rs. ${data.fullDaySummary.drinks.revenue.toFixed(2)}`);
            drawRow('Full Day Drinks Cost (CP):', `Rs. ${data.fullDaySummary.drinks.cost.toFixed(2)}`);
            drawRow('Full Day Drinks Profit:', `Rs. ${data.fullDaySummary.drinks.profit.toFixed(2)} (${data.fullDaySummary.drinks.margin.toFixed(1)}% Margin)`, true);
          }

          doc.moveDown(1.5);
        }

        // Top Selling Dishes Section
        if (data.topDishes && data.topDishes.length > 0) {
          if (doc.y > 620) doc.addPage();
          doc.fillColor('black').fontSize(16).font('Helvetica-Bold').text('Top Selling Dishes (This Shift)');
          doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke();
          doc.moveDown(0.8);

          let y = doc.y;
          doc.fontSize(11).font('Helvetica-Bold');
          doc.text('Dish Name', 50, y);
          doc.text('Quantity Sold', 300, y);
          doc.text('Revenue', 450, y, { align: 'right' });
          doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).stroke();
          doc.moveDown(0.4);

          doc.font('Helvetica');
          for (const dish of data.topDishes) {
            y = doc.y;
            doc.fontSize(10);
            doc.text(dish.name, 50, y, { width: 240 });
            doc.text(`${dish.qty} orders`, 300, y);
            doc.text(`Rs. ${dish.total.toFixed(2)}`, 450, y, { align: 'right' });
            doc.moveDown(0.2);
          }

          doc.moveDown(1.5);
        }

        // Drinks Sales, Cost & Profit Analysis Section
        const soldDrinks = (data.drinksInventory || []).filter((d) => (d.sold || 0) > 0);
        if (soldDrinks.length > 0) {
          if (doc.y > 580) doc.addPage();

          doc.fillColor('#047857').fontSize(16).font('Helvetica-Bold').text('Drinks Sales, Cost & Profit Analysis');
          doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor('#047857').stroke();
          doc.strokeColor('black');
          doc.moveDown(0.8);

          let y = doc.y;
          doc.fontSize(10).font('Helvetica-Bold').fillColor('black');
          doc.text('Drink Name', 50, y);
          doc.text('Sold', 200, y);
          doc.text('Cost (CP)', 240, y);
          doc.text('Price (SP)', 305, y);
          doc.text('Revenue', 375, y);
          doc.text('Profit', 460, y, { align: 'right' });
          doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).stroke();
          doc.moveDown(0.4);

          doc.font('Helvetica');
          for (const d of soldDrinks) {
            if (doc.y > 710) {
              doc.addPage();
              y = doc.y;
              doc.fontSize(10).font('Helvetica-Bold');
              doc.text('Drink Name', 50, y);
              doc.text('Sold', 200, y);
              doc.text('Cost (CP)', 240, y);
              doc.text('Price (SP)', 305, y);
              doc.text('Revenue', 375, y);
              doc.text('Profit', 460, y, { align: 'right' });
              doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).stroke();
              doc.moveDown(0.4);
              doc.font('Helvetica');
            }

            y = doc.y;
            const rev = Number(d.revenue || (d.sold || 0) * (d.sellingPrice || 0));
            const cst = Number(d.cost || (d.sold || 0) * (d.costPrice || 0));
            const prof = Number(d.profit || rev - cst);

            doc.fontSize(9.5);
            doc.text(d.name, 50, y, { width: 145 });
            doc.text(`${d.sold} ${d.unit || ''}`, 200, y);
            doc.text(`Rs.${d.costPrice || 0}`, 240, y);
            doc.text(`Rs.${d.sellingPrice || 0}`, 305, y);
            doc.text(`Rs.${rev.toFixed(0)}`, 375, y);
            doc.font('Helvetica-Bold').fillColor('#047857');
            doc.text(`+Rs.${prof.toFixed(0)}`, 460, y, { align: 'right' });
            doc.font('Helvetica').fillColor('black');
            doc.moveDown(0.2);
          }

          if (data.drinksSummary) {
            doc.moveDown(0.5);
            doc.font('Helvetica-Bold').fontSize(10).fillColor('#047857');
            doc.text(
              `Drinks Totals: Sold: ${data.drinksSummary.totalSoldUnits} units | Revenue: Rs.${data.drinksSummary.totalRevenue.toFixed(2)} | Cost: Rs.${data.drinksSummary.totalCost.toFixed(2)} | Net Profit: Rs.${data.drinksSummary.totalProfit.toFixed(2)} (${data.drinksSummary.margin.toFixed(1)}% Margin)`,
              50,
              doc.y,
              { align: 'center' }
            );
            doc.font('Helvetica').fillColor('black');
          }

          doc.moveDown(1.5);
        }

        // Drinks Inventory Section (From Drinks Tab)
        if (data.drinksInventory && data.drinksInventory.length > 0) {
          if (doc.y > 600) doc.addPage();

          doc.fillColor('#C2410C').fontSize(16).font('Helvetica-Bold').text('Drinks Current Stock & Inventory (Drinks Tab)');
          doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor('#C2410C').stroke();
          doc.strokeColor('black');
          doc.moveDown(0.8);

          // Table Header
          let y = doc.y;
          doc.fontSize(10).font('Helvetica-Bold').fillColor('black');
          doc.text('Drink Name', 50, y);
          doc.text('Category', 210, y);
          doc.text('Cost / Sell', 310, y);
          doc.text('Activity', 400, y);
          doc.text('Stock', 490, y, { align: 'right' });
          doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).stroke();
          doc.moveDown(0.4);

          doc.font('Helvetica');
          for (const d of data.drinksInventory) {
            if (doc.y > 710) {
              doc.addPage();
              y = doc.y;
              doc.fontSize(10).font('Helvetica-Bold');
              doc.text('Drink Name', 50, y);
              doc.text('Category', 210, y);
              doc.text('Cost / Sell', 310, y);
              doc.text('Activity', 400, y);
              doc.text('Stock', 490, y, { align: 'right' });
              doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).stroke();
              doc.moveDown(0.4);
              doc.font('Helvetica');
            }

            y = doc.y;
            const soldText = d.sold ? `-${d.sold}` : '';
            const inText = d.restocked ? `+${d.restocked}` : '';
            const actText = [soldText, inText].filter(Boolean).join(', ') || '-';

            const qtyNum = Number(d.currentStock || 0);
            const isZero = qtyNum <= 0;

            doc.fontSize(9.5);
            doc.text(d.name, 50, y, { width: 155 });
            doc.text(d.category || 'Drinks', 210, y, { width: 95 });
            doc.text(`Rs.${d.costPrice || 0} / Rs.${d.sellingPrice || 0}`, 310, y, { width: 85 });
            doc.text(actText, 400, y, { width: 85 });
            if (isZero) doc.fillColor('red').font('Helvetica-Bold');
            doc.text(`${qtyNum} ${d.unit || 'btl'}`, 490, y, { align: 'right' });
            doc.fillColor('black').font('Helvetica');
            doc.moveDown(0.2);
          }

          doc.moveDown(1.5);
        }

        // Kitchen Ingredients Section
        if (data.inventory && data.inventory.length > 0) {
          if (doc.y > 600) doc.addPage();

          doc.fillColor('black').fontSize(16).font('Helvetica-Bold').text('Kitchen Ingredients Inventory');
          doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke();
          doc.moveDown(0.8);

          // Table Header
          let y = doc.y;
          doc.fontSize(11).font('Helvetica-Bold');
          doc.text('Ingredient', 50, y);
          doc.text('Current Available', 400, y, { align: 'right' });
          doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).stroke();
          doc.moveDown(0.4);

          doc.font('Helvetica');
          for (const item of data.inventory) {
            if (doc.y > 710) {
              doc.addPage();
              y = doc.y;
              doc.font('Helvetica-Bold');
              doc.text('Ingredient', 50, y);
              doc.text('Current Available', 400, y, { align: 'right' });
              doc.moveTo(50, doc.y + 2).lineTo(550, doc.y + 2).stroke();
              doc.moveDown(0.4);
              doc.font('Helvetica');
            }

            y = doc.y;
            doc.fontSize(10);
            doc.text(item.name, 50, y);
            const qtyNum = Number(item.quantity);
            const qtyStr = isNaN(qtyNum) ? '0.00' : qtyNum.toFixed(2);
            doc.text(`${qtyStr} ${item.unit || 'unit'}`, 400, y, { align: 'right' });
            doc.moveDown(0.2);
          }
        }

        doc.end();

        stream.on('finish', () => resolve(outputPath));
        stream.on('error', (err) => reject(err));
      } catch (err) {
        reject(err);
      }
    });
  }

  static generateCustomerBillPdf(
    data: {
      restaurantName: string;
      restaurantAddress?: string;
      restaurantPhone?: string;
      gstNumber?: string;
      billNumber: string;
      orderNumber: string;
      billDate: string;
      tableName?: string;
      paymentMethod?: string;
      items: Array<{ name: string; unitPrice: number; quantity: number; lineTotal: number }>;
      subtotal: number;
      discount: number;
      cgst: number;
      sgst: number;
      tax: number;
      total: number;
    },
    outputPath: string
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({ size: 'A5', margin: 32 });
        const stream = fs.createWriteStream(outputPath);

        doc.pipe(stream);

        // Header
        doc.fontSize(17).font('Helvetica-Bold').text((data.restaurantName || 'Restaurant').toUpperCase(), { align: 'center' });
        if (data.restaurantAddress) {
          doc.moveDown(0.2);
          doc.fontSize(9).font('Helvetica').fillColor('#333333').text(data.restaurantAddress, { align: 'center' });
        }
        if (data.restaurantPhone) {
          doc.fontSize(9).font('Helvetica').fillColor('#333333').text(`Contact: ${data.restaurantPhone}`, { align: 'center' });
        }
        if (data.gstNumber) {
          doc.fontSize(9).font('Helvetica').fillColor('#333333').text(`GSTIN: ${data.gstNumber}`, { align: 'center' });
        }

        doc.moveDown(0.6);
        doc.fillColor('black').moveTo(32, doc.y).lineTo(388, doc.y).stroke();
        doc.moveDown(0.5);

        doc.fontSize(12).font('Helvetica-Bold').text(data.tableName ? 'DINE IN BILL' : 'TAX INVOICE / BILL', { align: 'center' });
        doc.moveDown(0.5);

        // Meta
        doc.fontSize(9.5).font('Helvetica');
        const metaLeftX = 32;
        const metaRightX = 220;
        let y = doc.y;
        doc.text(`Bill No: ${data.billNumber}`, metaLeftX, y);
        doc.text(`Order No: ${data.orderNumber}`, metaRightX, y);
        doc.moveDown(0.35);

        y = doc.y;
        doc.text(`Date: ${data.billDate}`, metaLeftX, y);
        doc.text(`Payment: ${data.paymentMethod || 'CASH'}`, metaRightX, y);
        doc.moveDown(0.35);

        if (data.tableName) {
          doc.font('Helvetica-Bold').text(`Table No.: ${data.tableName}`, metaLeftX);
          doc.font('Helvetica');
          doc.moveDown(0.35);
        }

        doc.moveTo(32, doc.y).lineTo(388, doc.y).stroke();
        doc.moveDown(0.4);

        // Table Header
        y = doc.y;
        doc.fontSize(9.5).font('Helvetica-Bold');
        doc.text('Item', 32, y, { width: 175 });
        doc.text('Rate', 210, y, { width: 50, align: 'right' });
        doc.text('Qty', 265, y, { width: 35, align: 'right' });
        doc.text('Amount', 310, y, { width: 78, align: 'right' });
        doc.moveDown(0.3);
        doc.moveTo(32, doc.y).lineTo(388, doc.y).stroke();
        doc.moveDown(0.35);

        // Items
        doc.font('Helvetica').fontSize(9.5);
        for (const it of data.items) {
          if (doc.y > 515) {
            doc.addPage();
          }
          y = doc.y;
          doc.text(it.name, 32, y, { width: 175 });
          const afterNameY = doc.y;
          doc.text(Number(it.unitPrice || 0).toFixed(2), 210, y, { width: 50, align: 'right' });
          doc.text(String(it.quantity || 1), 265, y, { width: 35, align: 'right' });
          doc.text(Number(it.lineTotal || 0).toFixed(2), 310, y, { width: 78, align: 'right' });
          doc.y = Math.max(afterNameY, doc.y);
          doc.moveDown(0.25);
        }

        doc.moveTo(32, doc.y).lineTo(388, doc.y).stroke();
        doc.moveDown(0.5);

        // Totals
        const drawTotalRow = (label: string, val: string, bold = false) => {
          const rowY = doc.y;
          doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11.5 : 9.5);
          doc.text(label, 180, rowY, { width: 120, align: 'left' });
          doc.text(val, 300, rowY, { width: 88, align: 'right' });
          doc.moveDown(0.3);
        };

        drawTotalRow('Subtotal:', `Rs. ${Number(data.subtotal || 0).toFixed(2)}`);
        if (data.discount > 0) {
          drawTotalRow('Discount:', `-Rs. ${Number(data.discount).toFixed(2)}`);
        }
        drawTotalRow('CGST:', `Rs. ${Number(data.cgst || 0).toFixed(2)}`);
        drawTotalRow('SGST:', `Rs. ${Number(data.sgst || 0).toFixed(2)}`);
        doc.moveTo(180, doc.y).lineTo(388, doc.y).stroke();
        doc.moveDown(0.3);
        drawTotalRow('GRAND TOTAL:', `Rs. ${Number(data.total || 0).toFixed(2)}`, true);

        doc.moveDown(1);
        doc.fontSize(9.5).font('Helvetica-Bold').text('Thanks for Visiting! See You Again!', 32, doc.y, { align: 'center' });

        doc.end();

        stream.on('finish', () => resolve(outputPath));
        stream.on('error', (err) => reject(err));
      } catch (err) {
        reject(err);
      }
    });
  }

  static generateVisualCustomReport(data: VisualCustomReportData, outputPath: string): Promise<string> {
    return generateVisualCustomReportPdf(data, outputPath);
  }
}
