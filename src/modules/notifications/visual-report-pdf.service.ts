import PDFDocument from 'pdfkit';
import fs from 'fs';
import {
  VisualCustomReportData,
  DailyVisualReport,
  HourlyBucket,
  CategoryBreakdownItem,
  RankedItemSummary,
} from './custom-report.service';

const PAGE_W = 595.28; // A4 width
const PAGE_H = 841.89; // A4 height
const MARGIN_X = 24;
const CONTENT_W = PAGE_W - MARGIN_X * 2; // 547.28

const COLORS = {
  headerDark: '#0D2B31',
  headerAccent: '#143D45',
  amber: '#F59E0B',
  orange: '#EA580C',
  blue: '#2563EB',
  blueLight: '#DBEAFE',
  teal: '#0F766E',
  emerald: '#10B981',
  green: '#16A34A',
  red: '#EF4444',
  purple: '#8B5CF6',
  pink: '#EC4899',
  slate900: '#0F172A',
  slate700: '#334155',
  slate500: '#64748B',
  slate300: '#CBD5E1',
  slate200: '#E2E8F0',
  slate100: '#F1F5F9',
  slate50: '#F8FAFC',
  white: '#FFFFFF',
};

function fmtRs(val: number, decimals = 0): string {
  const num = Number(val || 0);
  const abs = Math.abs(num);
  const formatted = abs.toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${num < 0 ? '-' : ''}Rs.${formatted}`;
}

function fmtCompactRs(val: number): string {
  const n = Number(val || 0);
  if (n >= 100000) return `Rs.${(n / 100000).toFixed(1)}L`;
  if (n >= 1000) return `Rs.${(n / 1000).toFixed(1)}K`;
  return `Rs.${Math.round(n)}`;
}

function drawRoundedCard(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  fillColor = COLORS.white,
  strokeColor = COLORS.slate200,
  radius = 8
) {
  doc.save();
  doc.roundedRect(x, y, w, h, radius).fillAndStroke(fillColor, strokeColor);
  doc.restore();
}

function drawSectionHeading(doc: PDFKit.PDFDocument, x: number, y: number, title: string, accentColor = COLORS.teal) {
  doc.save();
  doc.roundedRect(x, y + 1, 4, 11, 2).fill(accentColor);
  doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(10.5).text(title, x + 9, y, {
    width: 240,
    lineBreak: false,
    ellipsis: true,
  });
  doc.restore();
}

function drawHeaderBanner(
  doc: PDFKit.PDFDocument,
  restaurantName: string,
  title: string,
  subtitle: string,
  badgeTopLabel: string,
  badgeMainText: string,
  badgeSubText: string
) {
  doc.save();
  // Dark banner base
  doc.rect(0, 0, PAGE_W, 74).fill(COLORS.headerDark);
  // Subtle geometric right accent panel
  doc.polygon([360, 0], [PAGE_W, 0], [PAGE_W, 74], [320, 74]).fill(COLORS.headerAccent);
  // Orange bottom accent bar
  doc.rect(0, 74, PAGE_W, 3).fill(COLORS.amber);

  // Left circular chef/report emblem
  doc.circle(46, 37, 19).lineWidth(1.5).fillAndStroke('#174952', COLORS.amber);
  doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(13).text('RP', 27, 30.5, {
    width: 38,
    align: 'center',
    lineBreak: false,
  });

  // Restaurant + Report Title
  doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(15.5).text(title, 76, 17, {
    width: 315,
    lineBreak: false,
    ellipsis: true,
  });
  doc.fillColor('#CBD5E1').font('Helvetica').fontSize(9.5).text(`${restaurantName}  •  ${subtitle}`, 76, 39, {
    width: 315,
    lineBreak: false,
    ellipsis: true,
  });

  // Right Date Card
  doc.roundedRect(408, 13, 163, 48, 7).lineWidth(1).fillAndStroke('#10353C', '#2E6670');
  doc.fillColor('#94A3B8').font('Helvetica-Bold').fontSize(7.5).text(badgeTopLabel.toUpperCase(), 418, 19, {
    width: 143,
    lineBreak: false,
  });
  doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(11).text(badgeMainText, 418, 30, {
    width: 143,
    lineBreak: false,
    ellipsis: true,
  });
  doc.fillColor(COLORS.amber).font('Helvetica').fontSize(8.2).text(badgeSubText, 418, 45, {
    width: 143,
    lineBreak: false,
    ellipsis: true,
  });
  doc.restore();
}

interface KpiItem {
  label: string;
  value: string;
  subText: string;
  accent: string;
  bgTint: string;
}

function drawKpiRow(doc: PDFKit.PDFDocument, y: number, items: KpiItem[]) {
  const gap = 8;
  const cardW = (CONTENT_W - gap * (items.length - 1)) / items.length;
  const cardH = 62;

  items.forEach((item, idx) => {
    const x = MARGIN_X + idx * (cardW + gap);
    drawRoundedCard(doc, x, y, cardW, cardH, item.bgTint, COLORS.slate200, 7);

    doc.save();
    // Top color bar inside KPI card
    doc.roundedRect(x + 8, y + 8, 18, 3.5, 1.5).fill(item.accent);
    doc.fillColor(COLORS.slate500).font('Helvetica-Bold').fontSize(7.5).text(item.label, x + 8, y + 16, {
      width: cardW - 16,
      lineBreak: false,
      ellipsis: true,
    });
    doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(12.5).text(item.value, x + 8, y + 29, {
      width: cardW - 16,
      lineBreak: false,
      ellipsis: true,
    });
    doc.fillColor(item.accent).font('Helvetica').fontSize(7.3).text(item.subText, x + 8, y + 46, {
      width: cardW - 16,
      lineBreak: false,
      ellipsis: true,
    });
    doc.restore();
  });
}

function drawHourlyBarLineChart(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  hourly: HourlyBucket[]
) {
  drawRoundedCard(doc, x, y, w, h, COLORS.white, COLORS.slate200, 8);
  drawSectionHeading(doc, x + 10, y + 10, title, COLORS.blue);

  // Legend pills
  doc.save();
  doc.roundedRect(x + w - 122, y + 11, 8, 8, 2).fill(COLORS.blue);
  doc.fillColor(COLORS.slate700).font('Helvetica').fontSize(7.5).text('Orders', x + w - 111, y + 11, { lineBreak: false });
  doc.circle(x + w - 66, y + 15, 3).fill(COLORS.orange);
  doc.fillColor(COLORS.slate700).text('Sales (Rs)', x + w - 60, y + 11, { lineBreak: false });
  doc.restore();

  const plotX = x + 28;
  const plotY = y + 32;
  const plotW = w - 62;
  const plotH = h - 54;

  const data = hourly.length > 0 ? hourly : [{ hour: 12, label: '12 PM', orders: 0, revenue: 0, foodRevenue: 0, drinksRevenue: 0 }];
  const maxOrders = Math.max(4, ...data.map((d) => d.orders));
  const maxRev = Math.max(100, ...data.map((d) => d.revenue));

  doc.save();
  // Gridlines & left/right Y axes
  for (let step = 0; step <= 4; step++) {
    const gy = plotY + plotH - (step / 4) * plotH;
    doc.moveTo(plotX, gy).lineTo(plotX + plotW, gy).lineWidth(0.5).strokeColor(COLORS.slate200).stroke();
    const orderTick = Math.round((maxOrders * step) / 4);
    const revTick = (maxRev * step) / 4;
    doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(6.8).text(String(orderTick), x + 4, gy - 3, {
      width: 21,
      align: 'right',
      lineBreak: false,
    });
    doc.text(fmtCompactRs(revTick), plotX + plotW + 4, gy - 3, {
      width: 29,
      align: 'left',
      lineBreak: false,
    });
  }

  const slotW = plotW / data.length;
  const barW = Math.max(4, Math.min(12, slotW * 0.58));

  const linePts: Array<{ px: number; py: number }> = [];

  data.forEach((bucket, i) => {
    const cx = plotX + i * slotW + slotW / 2;
    const barH = (bucket.orders / maxOrders) * plotH;
    if (barH > 0.5) {
      doc.roundedRect(cx - barW / 2, plotY + plotH - barH, barW, barH, 2).fill('#60A5FA');
    }

    const revY = plotY + plotH - (bucket.revenue / maxRev) * plotH;
    linePts.push({ px: cx, py: revY });

    // Show every 2nd or 3rd hour label so labels stay crisp
    const labelStep = data.length > 14 ? 3 : 2;
    if (i % labelStep === 0 || i === data.length - 1) {
      doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(6.5).text(bucket.label, cx - 14, plotY + plotH + 5, {
        width: 28,
        align: 'center',
        lineBreak: false,
      });
    }
  });

  // Orange revenue polyline
  if (linePts.length > 1) {
    doc.moveTo(linePts[0].px, linePts[0].py);
    for (let i = 1; i < linePts.length; i++) {
      doc.lineTo(linePts[i].px, linePts[i].py);
    }
    doc.lineWidth(1.6).strokeColor(COLORS.orange).stroke();
  }
  linePts.forEach((pt) => {
    doc.circle(pt.px, pt.py, 2.3).fillAndStroke(COLORS.white, COLORS.orange);
  });

  doc.restore();
}

function drawDonutSegment(
  doc: PDFKit.PDFDocument,
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  startAngle: number,
  endAngle: number,
  color: string
) {
  if (endAngle - startAngle <= 0.001) return;
  const steps = Math.max(12, Math.ceil(((endAngle - startAngle) / (Math.PI * 2)) * 60));
  doc.save();
  doc.moveTo(cx + rOuter * Math.cos(startAngle), cy + rOuter * Math.sin(startAngle));
  for (let i = 1; i <= steps; i++) {
    const a = startAngle + ((endAngle - startAngle) * i) / steps;
    doc.lineTo(cx + rOuter * Math.cos(a), cy + rOuter * Math.sin(a));
  }
  for (let i = steps; i >= 0; i--) {
    const a = startAngle + ((endAngle - startAngle) * i) / steps;
    doc.lineTo(cx + rInner * Math.cos(a), cy + rInner * Math.sin(a));
  }
  doc.closePath().fill(color);
  doc.restore();
}

function drawStatusDonutCard(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  stats: {
    totalOrders: number;
    completedOrders: number;
    cancelledOrders: number;
    pendingOrders: number;
    foodSales: number;
    drinksSales: number;
  }
) {
  drawRoundedCard(doc, x, y, w, h, COLORS.white, COLORS.slate200, 8);
  drawSectionHeading(doc, x + 10, y + 10, 'Order Status & Mix', COLORS.green);

  const cx = x + 56;
  const cy = y + 84;
  const total = Math.max(0, stats.totalOrders);

  const segments = [
    { label: 'Completed', count: stats.completedOrders, color: COLORS.green },
    { label: 'Pending', count: stats.pendingOrders, color: COLORS.amber },
    { label: 'Cancelled', count: stats.cancelledOrders, color: COLORS.red },
  ];

  if (total === 0) {
    drawDonutSegment(doc, cx, cy, 38, 22, 0, Math.PI * 2, COLORS.slate200);
  } else {
    let angle = -Math.PI / 2;
    segments.forEach((seg) => {
      if (seg.count <= 0) return;
      const sweep = (seg.count / total) * Math.PI * 2;
      drawDonutSegment(doc, cx, cy, 38, 22, angle, angle + sweep, seg.color);
      angle += sweep;
    });
  }

  doc.save();
  doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(12).text(String(total), cx - 20, cy - 9, {
    width: 40,
    align: 'center',
    lineBreak: false,
  });
  doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(7).text('Orders', cx - 20, cy + 5, {
    width: 40,
    align: 'center',
    lineBreak: false,
  });

  // Legend rows on right of donut
  const legX = x + 106;
  let legY = y + 48;
  segments.forEach((seg) => {
    const pct = total > 0 ? ((seg.count / total) * 100).toFixed(0) : '0';
    doc.circle(legX + 4, legY + 4, 3.5).fill(seg.color);
    doc.fillColor(COLORS.slate700).font('Helvetica').fontSize(8).text(seg.label, legX + 12, legY, {
      width: 55,
      lineBreak: false,
    });
    doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(8).text(`${seg.count} (${pct}%)`, legX + 64, legY, {
      width: 45,
      align: 'right',
      lineBreak: false,
    });
    legY += 16;
  });

  // Food vs Drinks split bar at bottom of Donut card
  const splitY = y + 128;
  const totalSales = stats.foodSales + stats.drinksSales;
  const foodPct = totalSales > 0 ? (stats.foodSales / totalSales) * 100 : 100;
  doc.fillColor(COLORS.slate500).font('Helvetica-Bold').fontSize(7.2).text(
    `Food ${fmtCompactRs(stats.foodSales)}  vs  Drinks ${fmtCompactRs(stats.drinksSales)}`,
    x + 12,
    splitY,
    { width: w - 24, lineBreak: false }
  );
  const barTrackW = w - 24;
  doc.roundedRect(x + 12, splitY + 12, barTrackW, 7, 3).fill('#DBEAFE');
  if (totalSales > 0) {
    const fw = Math.max(4, (foodPct / 100) * barTrackW);
    doc.roundedRect(x + 12, splitY + 12, fw, 7, 3).fill(COLORS.orange);
  }
  doc.restore();
}

function drawWideTrendChart(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  points: Array<{ label: string; total: number; foodSales: number; drinksSales: number; highlight?: boolean }>,
  showFoodDrinksBars: boolean
) {
  drawRoundedCard(doc, x, y, w, h, COLORS.white, COLORS.slate200, 8);
  drawSectionHeading(doc, x + 10, y + 10, title, COLORS.blue);

  if (showFoodDrinksBars) {
    doc.save();
    doc.roundedRect(x + w - 210, y + 11, 8, 8, 2).fill(COLORS.emerald);
    doc.fillColor(COLORS.slate700).font('Helvetica').fontSize(7.5).text('Food', x + w - 199, y + 11, { lineBreak: false });
    doc.roundedRect(x + w - 165, y + 11, 8, 8, 2).fill('#60A5FA');
    doc.fillColor(COLORS.slate700).text('Drinks', x + w - 154, y + 11, { lineBreak: false });
    doc.circle(x + w - 108, y + 15, 3).fill(COLORS.blue);
    doc.fillColor(COLORS.slate700).text('Total Revenue', x + w - 102, y + 11, { lineBreak: false });
    doc.restore();
  }

  const plotX = x + 44;
  const plotY = y + 36;
  const plotW = w - 62;
  const plotH = h - 62;

  const data = points.length > 0 ? points : [{ label: '-', total: 0, foodSales: 0, drinksSales: 0 }];
  const maxVal = Math.max(100, ...data.map((p) => p.total));

  doc.save();
  for (let step = 0; step <= 4; step++) {
    const gy = plotY + plotH - (step / 4) * plotH;
    doc.moveTo(plotX, gy).lineTo(plotX + plotW, gy).lineWidth(0.5).strokeColor(COLORS.slate200).stroke();
    doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(6.8).text(fmtCompactRs((maxVal * step) / 4), x + 4, gy - 3, {
      width: 36,
      align: 'right',
      lineBreak: false,
    });
  }

  const slotW = data.length > 1 ? plotW / data.length : plotW;
  const coords: Array<{ px: number; py: number; pt: typeof data[number]; idx: number }> = data.map((pt, idx) => {
    const px =
      data.length === 1
        ? plotX + plotW / 2
        : showFoodDrinksBars
          ? plotX + idx * slotW + slotW / 2
          : plotX + (idx / (data.length - 1)) * plotW;
    const py = plotY + plotH - (pt.total / maxVal) * plotH;
    return { px, py, pt, idx };
  });

  // Optional Food/Drinks stacked bars behind line (great for 31-day overview!)
  if (showFoodDrinksBars) {
    const bw = Math.max(3, Math.min(12, slotW * 0.56));
    coords.forEach(({ px, pt }) => {
      const foodH = (pt.foodSales / maxVal) * plotH;
      const drinksH = (pt.drinksSales / maxVal) * plotH;
      if (foodH > 0.5) {
        doc.rect(px - bw / 2, plotY + plotH - foodH, bw, foodH).fill('#A7F3D0');
      }
      if (drinksH > 0.5) {
        doc.rect(px - bw / 2, plotY + plotH - foodH - drinksH, bw, drinksH).fill('#93C5FD');
      }
    });
  } else if (coords.length > 1) {
    // Area fill under 7-day trend line
    const polyPts: [number, number][] = [
      [coords[0].px, plotY + plotH],
      ...coords.map((c): [number, number] => [c.px, c.py]),
      [coords[coords.length - 1].px, plotY + plotH],
    ];
    doc.fillOpacity(0.28).polygon(...polyPts).fill('#60A5FA').fillOpacity(1);
  }

  // Trend polyline
  if (coords.length > 1) {
    doc.moveTo(coords[0].px, coords[0].py);
    for (let i = 1; i < coords.length; i++) {
      doc.lineTo(coords[i].px, coords[i].py);
    }
    doc.lineWidth(2).strokeColor(COLORS.blue).stroke();
  }

  // Peak & highlight label logic
  let peakIdx = 0;
  coords.forEach((c, i) => {
    if (c.pt.total >= coords[peakIdx].pt.total) peakIdx = i;
  });

  const xStep = data.length > 16 ? 3 : data.length > 10 ? 2 : 1;
  coords.forEach(({ px, py, pt, idx }) => {
    const isHighlight = pt.highlight || (showFoodDrinksBars && idx === peakIdx);
    doc.circle(px, py, isHighlight ? 3.8 : 2.6).fillAndStroke(COLORS.white, isHighlight ? COLORS.headerDark : COLORS.blue);

    // Value label above points
    if (!showFoodDrinksBars || isHighlight) {
      if (isHighlight) {
        const pillW = 54;
        const pillX = Math.max(plotX, Math.min(plotX + plotW - pillW, px - pillW / 2));
        const pillY = Math.max(y + 22, py - 21);
        doc.roundedRect(pillX, pillY, pillW, 14, 4).fill(COLORS.headerDark);
        doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(7).text(fmtCompactRs(pt.total), pillX, pillY + 3.5, {
          width: pillW,
          align: 'center',
          lineBreak: false,
        });
      } else {
        doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(7).text(fmtCompactRs(pt.total), px - 22, py - 12, {
          width: 44,
          align: 'center',
          lineBreak: false,
        });
      }
    }

    if (idx % xStep === 0 || idx === coords.length - 1) {
      if (pt.highlight) {
        doc.roundedRect(px - 20, plotY + plotH + 4, 40, 13, 3).fill(COLORS.headerDark);
        doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(6.6).text(pt.label, px - 20, plotY + plotH + 7, {
          width: 40,
          align: 'center',
          lineBreak: false,
        });
      } else {
        doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(6.5).text(pt.label, px - 18, plotY + plotH + 6, {
          width: 36,
          align: 'center',
          lineBreak: false,
        });
      }
    }
  });

  doc.restore();
}

function drawTopItemsCard(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  items: RankedItemSummary[]
) {
  drawRoundedCard(doc, x, y, w, h, COLORS.white, COLORS.slate200, 8);
  drawSectionHeading(doc, x + 10, y + 10, title, COLORS.amber);

  doc.save();
  // Column headers
  const hdrY = y + 30;
  doc.rect(x + 10, hdrY, w - 20, 16).fill(COLORS.slate50);
  doc.fillColor(COLORS.slate500).font('Helvetica-Bold').fontSize(7.2);
  doc.text('#', x + 14, hdrY + 4, { lineBreak: false });
  doc.text('Item (Food / Drink)', x + 32, hdrY + 4, { width: 130, lineBreak: false });
  doc.text('Qty', x + w - 102, hdrY + 4, { width: 32, align: 'right', lineBreak: false });
  doc.text('Revenue', x + w - 66, hdrY + 4, { width: 52, align: 'right', lineBreak: false });

  if (!items || items.length === 0) {
    doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(9).text('No paid item sales recorded for this period.', x + 14, y + 95, {
      width: w - 28,
      align: 'center',
    });
    doc.restore();
    return;
  }

  const maxRows = 7;
  let ry = hdrY + 20;
  items.slice(0, maxRows).forEach((item, idx) => {
    const badgeColor = idx === 0 ? COLORS.amber : idx === 1 ? '#FB923C' : idx === 2 ? '#FACC15' : COLORS.slate300;
    doc.circle(x + 19, ry + 7, 6.5).fill(badgeColor);
    doc.fillColor(idx < 3 ? COLORS.white : COLORS.slate900).font('Helvetica-Bold').fontSize(7).text(String(idx + 1), x + 12.5, ry + 4, {
      width: 13,
      align: 'center',
      lineBreak: false,
    });

    const isDrink = item.type === 'DRINK';
    const tagBg = isDrink ? '#DBEAFE' : '#FFEDD5';
    const tagFg = isDrink ? '#1D4ED8' : '#C2410C';
    doc.roundedRect(x + 31, ry + 2, 27, 10, 2.5).fill(tagBg);
    doc.fillColor(tagFg).font('Helvetica-Bold').fontSize(5.8).text(isDrink ? 'DRINK' : 'FOOD', x + 31, ry + 4.3, {
      width: 27,
      align: 'center',
      lineBreak: false,
    });

    doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(8).text(item.name, x + 62, ry + 3, {
      width: w - 166,
      lineBreak: false,
      ellipsis: true,
    });
    doc.fillColor(COLORS.slate700).font('Helvetica').fontSize(8).text(String(item.qty), x + w - 102, ry + 3, {
      width: 32,
      align: 'right',
      lineBreak: false,
    });
    doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(8).text(fmtRs(item.revenue), x + w - 66, ry + 3, {
      width: 52,
      align: 'right',
      lineBreak: false,
    });

    if (idx < Math.min(maxRows, items.length) - 1) {
      doc.moveTo(x + 12, ry + 18).lineTo(x + w - 12, ry + 18).lineWidth(0.4).strokeColor(COLORS.slate100).stroke();
    }
    ry += 21;
  });

  doc.restore();
}

function drawCategoryBarsCard(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  categories: CategoryBreakdownItem[]
) {
  drawRoundedCard(doc, x, y, w, h, COLORS.white, COLORS.slate200, 8);
  drawSectionHeading(doc, x + 10, y + 10, title, COLORS.purple);

  doc.save();
  if (!categories || categories.length === 0) {
    doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(9).text('No category revenue data for this period.', x + 14, y + 95, {
      width: w - 28,
      align: 'center',
    });
    doc.restore();
    return;
  }

  const barPalette = [COLORS.blue, COLORS.amber, COLORS.teal, COLORS.purple, COLORS.pink, COLORS.slate500];
  let cy = y + 34;
  const trackW = w - 28;

  categories.slice(0, 6).forEach((cat, idx) => {
    const cColor = barPalette[idx % barPalette.length];
    doc.roundedRect(x + 14, cy + 2, 7, 7, 2).fill(cColor);
    doc.fillColor(COLORS.slate900).font('Helvetica-Bold').fontSize(8).text(cat.category, x + 25, cy + 1, {
      width: w - 125,
      lineBreak: false,
      ellipsis: true,
    });
    doc.fillColor(COLORS.slate700).font('Helvetica-Bold').fontSize(7.8).text(
      `${fmtRs(cat.revenue)} (${cat.percentage.toFixed(1)}%)`,
      x + w - 102,
      cy + 1,
      { width: 88, align: 'right', lineBreak: false }
    );

    doc.roundedRect(x + 14, cy + 13, trackW, 6.5, 3).fill(COLORS.slate100);
    const fillW = Math.max(4, (Math.min(100, cat.percentage) / 100) * trackW);
    doc.roundedRect(x + 14, cy + 13, fillW, 6.5, 3).fill(cColor);
    cy += 26;
  });

  doc.restore();
}

function drawBottomInsightsStrip(
  doc: PDFKit.PDFDocument,
  y: number,
  cols: Array<{ label: string; value: string; sub: string; accent: string }>
) {
  drawRoundedCard(doc, MARGIN_X, y, CONTENT_W, 74, '#F8FAFC', COLORS.slate200, 8);
  const colW = CONTENT_W / cols.length;

  doc.save();
  cols.forEach((col, i) => {
    const cx = MARGIN_X + i * colW;
    if (i > 0) {
      doc.moveTo(cx, y + 12).lineTo(cx, y + 62).lineWidth(0.7).strokeColor(COLORS.slate200).stroke();
    }
    doc.fillColor(COLORS.slate500).font('Helvetica-Bold').fontSize(7.5).text(col.label, cx + 10, y + 11, {
      width: colW - 20,
      align: 'center',
      lineBreak: false,
    });
    doc.fillColor(col.accent).font('Helvetica-Bold').fontSize(12.5).text(col.value, cx + 8, y + 26, {
      width: colW - 16,
      align: 'center',
      lineBreak: false,
      ellipsis: true,
    });
    doc.fillColor(COLORS.slate700).font('Helvetica').fontSize(7.2).text(col.sub, cx + 8, y + 46, {
      width: colW - 16,
      align: 'center',
      lineBreak: true,
    });
  });
  doc.restore();
}

function drawPageFooter(doc: PDFKit.PDFDocument, leftNote: string, pageLabel: string) {
  doc.save();
  doc.fillColor(COLORS.slate500).font('Helvetica').fontSize(7.5).text(leftNote, MARGIN_X, PAGE_H - 30, {
    width: 340,
    lineBreak: false,
  });
  doc.fillColor(COLORS.slate700).font('Helvetica-Bold').fontSize(7.5).text(pageLabel, PAGE_W - MARGIN_X - 180, PAGE_H - 30, {
    width: 180,
    align: 'right',
    lineBreak: false,
  });
  doc.rect(0, PAGE_H - 10, PAGE_W, 10).fill(COLORS.headerDark);
  doc.rect(0, PAGE_H - 13, PAGE_W * 0.65, 3).fill(COLORS.amber);
  doc.restore();
}

function renderSingleDayPage(
  doc: PDFKit.PDFDocument,
  restaurantName: string,
  day: DailyVisualReport,
  pageNum: number,
  totalPages: number,
  dayIndex: number,
  totalDays: number
) {
  const foodPct = day.totalSales > 0 ? ((day.foodSales / day.totalSales) * 100).toFixed(1) : '0.0';
  const drinksPct = day.totalSales > 0 ? ((day.drinksSales / day.totalSales) * 100).toFixed(1) : '0.0';

  drawHeaderBanner(
    doc,
    restaurantName,
    totalDays > 1 ? `Daily Sales Report — Day ${dayIndex} of ${totalDays}` : 'Daily Sales Report',
    'Food & Drinks Billing • Inventory & Profit',
    'Report Date',
    day.displayDate,
    `(${day.weekday})`
  );

  drawKpiRow(doc, 86, [
    {
      label: 'Total Orders',
      value: String(day.totalOrders),
      subText: `POS ${day.posOrders} • Online ${day.onlineOrders}`,
      accent: COLORS.blue,
      bgTint: '#F0F9FF',
    },
    {
      label: 'Food Sales',
      value: fmtRs(day.foodSales),
      subText: `${foodPct}% of day sales`,
      accent: COLORS.orange,
      bgTint: '#FFF7ED',
    },
    {
      label: 'Drinks Sales',
      value: fmtRs(day.drinksSales),
      subText: `${drinksPct}% • ${day.drinksUnitsSold} units`,
      accent: COLORS.teal,
      bgTint: '#F0FDFA',
    },
    {
      label: 'Total Revenue',
      value: fmtRs(day.totalSales),
      subText: `Avg Order ${fmtRs(day.avgOrderValue)}`,
      accent: COLORS.green,
      bgTint: '#ECFDF5',
    },
    {
      label: 'Completion Rate',
      value: `${day.completionRate.toFixed(1)}%`,
      subText: `GST ${fmtRs(day.taxes)}`,
      accent: COLORS.purple,
      bgTint: '#F5F3FF',
    },
  ]);

  drawHourlyBarLineChart(doc, MARGIN_X, 158, 316, 162, 'Hourly Sales & Orders', day.hourly);

  drawStatusDonutCard(doc, MARGIN_X + 324, 158, CONTENT_W - 324, 162, {
    totalOrders: day.totalOrders,
    completedOrders: day.completedOrders,
    cancelledOrders: day.cancelledOrders,
    pendingOrders: day.pendingOrders,
    foodSales: day.foodSales,
    drinksSales: day.drinksSales,
  });

  drawWideTrendChart(
    doc,
    MARGIN_X,
    330,
    CONTENT_W,
    154,
    `Revenue Trend (7 Days Ending ${day.displayDate})`,
    day.trailing7Days.map((t, idx) => ({
      label: t.shortLabel,
      total: t.revenue,
      foodSales: t.foodSales,
      drinksSales: t.drinksSales,
      highlight: idx === day.trailing7Days.length - 1,
    })),
    false
  );

  drawTopItemsCard(doc, MARGIN_X, 494, 294, 198, 'Top Selling Items (Food & Drinks)', day.topItems);
  drawCategoryBarsCard(doc, MARGIN_X + 302, 494, CONTENT_W - 302, 198, 'Sales by Category', day.categories);

  drawBottomInsightsStrip(doc, 702, [
    {
      label: 'Payment Modes',
      value: `Cash ${fmtCompactRs(day.cash)}`,
      sub: `UPI ${fmtCompactRs(day.upi)} • Card ${fmtCompactRs(day.card)} • Online ${fmtCompactRs(day.online)}`,
      accent: COLORS.slate900,
    },
    {
      label: 'Food vs Drinks',
      value: `${foodPct}% / ${drinksPct}%`,
      sub: `Food ${fmtRs(day.foodSales)} • Drinks ${fmtRs(day.drinksSales)}`,
      accent: COLORS.orange,
    },
    {
      label: 'Drinks P&L',
      value: fmtRs(day.drinksProfit),
      sub: `Sold ${day.drinksUnitsSold} • Restocked ${day.drinksRestockedUnits} • Cost ${fmtCompactRs(day.drinksCost)}`,
      accent: COLORS.green,
    },
    {
      label: 'Taxes & Discounts',
      value: fmtRs(day.taxes),
      sub: `Discounts Given: ${fmtRs(day.discounts)}`,
      accent: COLORS.blue,
    },
  ]);

  drawPageFooter(
    doc,
    `${restaurantName}  •  RestoPilot Owner Daily Breakdown (${day.date})`,
    totalDays > 1 ? `Day ${dayIndex} of ${totalDays}  •  Page ${pageNum} of ${totalPages}` : `Page ${pageNum} of ${totalPages}`
  );
}

function renderOverallSummaryPage(
  doc: PDFKit.PDFDocument,
  data: VisualCustomReportData,
  totalPages: number
) {
  const ov = data.overall;
  const foodPct = ov.totalSales > 0 ? ((ov.foodSales / ov.totalSales) * 100).toFixed(1) : '0.0';
  const drinksPct = ov.totalSales > 0 ? ((ov.drinksSales / ov.totalSales) * 100).toFixed(1) : '0.0';

  drawHeaderBanner(
    doc,
    data.restaurantName,
    `Period Sales Overview (${data.totalDays} Days)`,
    'Overall Food & Drinks Performance + Daily Trend',
    'Selected Range',
    `${data.fromDate} to ${data.toDate}`,
    `${data.totalDays} Daily Pages Follow ->`
  );

  drawKpiRow(doc, 86, [
    {
      label: 'Total Orders',
      value: String(ov.totalOrders),
      subText: `POS ${ov.posOrders} • Online ${ov.onlineOrders}`,
      accent: COLORS.blue,
      bgTint: '#F0F9FF',
    },
    {
      label: 'Total Food Sales',
      value: fmtRs(ov.foodSales),
      subText: `${foodPct}% of period sales`,
      accent: COLORS.orange,
      bgTint: '#FFF7ED',
    },
    {
      label: 'Total Drinks Sales',
      value: fmtRs(ov.drinksSales),
      subText: `${drinksPct}% • ${ov.drinksUnitsSold} units`,
      accent: COLORS.teal,
      bgTint: '#F0FDFA',
    },
    {
      label: 'Total Revenue',
      value: fmtRs(ov.totalSales),
      subText: `Daily Avg ${fmtRs(ov.dailyAvgSales)}`,
      accent: COLORS.green,
      bgTint: '#ECFDF5',
    },
    {
      label: 'Drinks Net Profit',
      value: fmtRs(ov.drinksProfit),
      subText: `Margin ${ov.drinksMargin.toFixed(1)}%`,
      accent: COLORS.purple,
      bgTint: '#F5F3FF',
    },
  ]);

  drawHourlyBarLineChart(doc, MARGIN_X, 158, 316, 162, 'Peak Hours Pattern (Overall)', ov.hourly);

  drawStatusDonutCard(doc, MARGIN_X + 324, 158, CONTENT_W - 324, 162, {
    totalOrders: ov.totalOrders,
    completedOrders: ov.completedOrders,
    cancelledOrders: ov.cancelledOrders,
    pendingOrders: ov.pendingOrders,
    foodSales: ov.foodSales,
    drinksSales: ov.drinksSales,
  });

  drawWideTrendChart(
    doc,
    MARGIN_X,
    330,
    CONTENT_W,
    154,
    `Daily Food & Drinks Revenue Graph (${data.fromDate} to ${data.toDate})`,
    data.days.map((d) => ({
      label: d.date.slice(5), // MM-DD
      total: d.totalSales,
      foodSales: d.foodSales,
      drinksSales: d.drinksSales,
    })),
    true
  );

  drawTopItemsCard(doc, MARGIN_X, 494, 294, 198, 'Top Selling Food & Drinks (Overall)', ov.topItems);
  drawCategoryBarsCard(doc, MARGIN_X + 302, 494, CONTENT_W - 302, 198, 'Overall Sales by Category', ov.categories);

  drawBottomInsightsStrip(doc, 702, [
    {
      label: 'Payment Collection',
      value: `Cash ${fmtCompactRs(ov.cash)}`,
      sub: `UPI ${fmtCompactRs(ov.upi)} • Card ${fmtCompactRs(ov.card)} • Online ${fmtCompactRs(ov.online)}`,
      accent: COLORS.slate900,
    },
    {
      label: 'Period Averages',
      value: fmtRs(ov.dailyAvgSales),
      sub: `Daily Avg • AOV ${fmtRs(ov.avgOrderValue)}`,
      accent: COLORS.orange,
    },
    {
      label: 'Drinks Stock & P&L',
      value: `${ov.totalDrinkUnitsInStock} in stock`,
      sub: `Sold ${ov.drinksUnitsSold} • Restocked ${ov.drinksRestockedUnits} • Cost ${fmtCompactRs(ov.drinksCost)}`,
      accent: COLORS.green,
    },
    {
      label: 'Taxes & Discounts',
      value: fmtRs(ov.taxes),
      sub: `Total Discounts: ${fmtRs(ov.discounts)}`,
      accent: COLORS.blue,
    },
  ]);

  drawPageFooter(
    doc,
    `${data.restaurantName}  •  Overview Page (Each Individual Day Follows Next)`,
    `Overall Summary  •  Page 1 of ${totalPages}`
  );
}

export function generateVisualCustomReportPdf(
  data: VisualCustomReportData,
  outputPath: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: [PAGE_W, PAGE_H],
        margin: 0,
        autoFirstPage: true,
        info: {
          Title: `${data.restaurantName} Sales Report (${data.fromDate} to ${data.toDate})`,
          Author: 'RestoPilot',
        },
      });
      const stream = fs.createWriteStream(outputPath);
      doc.pipe(stream);

      if (data.isSingleDay && data.days.length === 1) {
        renderSingleDayPage(doc, data.restaurantName, data.days[0], 1, 1, 1, 1);
      } else {
        const totalPages = 1 + data.days.length;
        renderOverallSummaryPage(doc, data, totalPages);

        data.days.forEach((day, idx) => {
          doc.addPage({ size: [PAGE_W, PAGE_H], margin: 0 });
          renderSingleDayPage(
            doc,
            data.restaurantName,
            day,
            idx + 2,
            totalPages,
            idx + 1,
            data.days.length
          );
        });
      }

      doc.end();
      stream.on('finish', () => resolve(outputPath));
      stream.on('error', (err) => reject(err));
    } catch (err) {
      reject(err);
    }
  });
}
