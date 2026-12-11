import mongoose from 'mongoose';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { Request, Response, NextFunction } from 'express';
import { Restaurant } from '../restaurants/restaurant.model';
import { Dish } from '../dishes/dish.model';
import { Order, OrderSource, OrderStatus, PaymentStatus, PaymentMethod } from '../orders/order.model';
import { Category } from '../categories/category.model';
import { applyDynamicPricingToDishes, calculateDynamicPrice } from '../../shared/utils/pricing';

export class PublicController {
  public static getRestaurantSlugFilter(slug: string | string[] | any, field: 'waiterSlug' | 'billingSlug' | 'onlineSlug' | 'kdsSlug' | 'inventorySlug' | 'tableQrSlug' = 'waiterSlug') {
    const raw = Array.isArray(slug) ? slug[0] : (typeof slug === 'string' ? slug : '');
    const cleaned = (raw || '').trim().toLowerCase();
    const base = cleaned.replace(/-(waiter|billing|kds|order|pos|inventory|qr)(-\d+)?$/, '');
    const isObjectId = mongoose.Types.ObjectId.isValid(cleaned);
    
    const candidateSlugs = Array.from(new Set([cleaned, base]));

    const orConditions: any[] = [];
    for (const s of candidateSlugs) {
      if (!s) continue;
      orConditions.push(
        { [field]: s },
        { waiterSlug: s },
        { billingSlug: s },
        { onlineSlug: s },
        { kdsSlug: s },
        { inventorySlug: s },
        { tableQrSlug: s }
      );
    }
    if (isObjectId) {
      orConditions.push({ _id: cleaned });
    }

    return { $or: orConditions };
  }

  private static async generateUniqueSlug(Model: any, baseSlug: string, field: string): Promise<string> {
    let slug = baseSlug;
    let counter = 1;
    while (await Model.exists({ [field]: slug })) {
      slug = `${baseSlug}-${counter}`;
      counter++;
    }
    return slug;
  }
  static async getRestaurantMenu(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'onlineSlug')).lean();
      
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Restaurant not found or online ordering is disabled' });
      }

      const categories = await Category.find({ restaurantId: restaurant._id, isDeleted: { $ne: true }, isActive: { $ne: false } }).sort({ displayOrder: 1 }).lean();
      const activeCategoryIds = categories.map(c => c._id);
      let dishes = await Dish.find({ 
        restaurantId: restaurant._id, 
        isDeleted: { $ne: true },
        categoryId: { $in: activeCategoryIds }
      })
        .populate('categoryId')
        .sort({ displayOrder: 1, createdAt: -1 })
        .lean();
      
      dishes = applyDynamicPricingToDishes(dishes, restaurant);

      res.status(200).json({
        success: true,
        data: {
          restaurant: { 
            name: restaurant.name, 
            address: restaurant.address, 
            phone: restaurant.phone, 
            gstNumber: restaurant.gstNumber, 
            logo: restaurant.logo, 
            currency: restaurant.currency 
          },
          categories,
          dishes
        }
      });
    } catch (error) {
      next(error);
    }
  }

  static async placeOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const { items, customerInfo, expectedTotal } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'onlineSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Restaurant not found' });
      }

      if (!items || !items.length || !customerInfo || !customerInfo.name || !customerInfo.phone) {
        return res.status(400).json({ success: false, message: 'Invalid order data' });
      }

      let subtotal = 0;
      let cgst = 0;
      let sgst = 0;
      
      const activeCategories = await Category.find({ restaurantId: restaurant._id, isDeleted: { $ne: true }, isActive: { $ne: false } }).select('_id');
      const activeCategoryIds = new Set(activeCategories.map(c => c._id.toString()));

      const orderItems = [];
      for (const item of items) {
        const dish = await Dish.findOne({ _id: item.dishId, restaurantId: restaurant._id }).lean();
        if (!dish || !dish.isAvailable || (dish.categoryId && !activeCategoryIds.has(dish.categoryId.toString()))) {
          return res.status(400).json({ success: false, message: `Dish unavailable or category inactive` });
        }
        
        const currentPrice = calculateDynamicPrice(dish.price, restaurant);
        const lineTotal = currentPrice * item.quantity;
        const lineTaxRate = dish.taxRate ?? 5;
        const lineCgst = Number(((lineTotal * (lineTaxRate / 2)) / 100).toFixed(2));
        const lineSgst = Number(((lineTotal * (lineTaxRate / 2)) / 100).toFixed(2));

        subtotal += lineTotal;
        cgst += lineCgst;
        sgst += lineSgst;
        
        orderItems.push({
          dishId: dish._id,
          dishName: dish.name,
          quantity: item.quantity,
          unitPrice: currentPrice,
          taxRate: lineTaxRate,
          lineTotal
        });
      }

      subtotal = Number(subtotal.toFixed(2));
      cgst = Number(cgst.toFixed(2));
      sgst = Number(sgst.toFixed(2));
      const tax = Number((cgst + sgst).toFixed(2));
      const total = Number((subtotal + tax).toFixed(2));
      
      if (expectedTotal !== undefined && Math.abs(total - expectedTotal) > 0.01) {
        return res.status(409).json({ success: false, message: 'Price mismatch. The menu prices have updated. Please refresh the menu and try again.' });
      }
      
      const orderNumber = `ONL-${Math.floor(100000 + Math.random() * 900000)}`;

      const newOrder = new Order({
        restaurantId: restaurant._id,
        orderNumber,
        items: orderItems,
        subtotal,
        discount: 0,
        tax,
        cgst,
        sgst,
        total,
        orderSource: OrderSource.ONLINE,
        orderStatus: OrderStatus.PLACED,
        paymentStatus: PaymentStatus.PENDING,
        customerInfo
      });

      await newOrder.save();

      try {
        const { emitToTenant } = await import('../../shared/utils/socket');
        emitToTenant(restaurant._id.toString(), 'order_sent', { order: newOrder });
        emitToTenant(restaurant._id.toString(), 'new_online_order', { order: newOrder });
      } catch (sockErr) {
        console.error('Failed to emit online order socket notification:', sockErr);
      }

      res.status(201).json({
        success: true,
        data: newOrder
      });
    } catch (error) {
      next(error);
    }
  }

  private static async resolveRestaurantFromReq(req: Request) {
    const reqAny = req as any;
    console.log("RESOLVING RESTAURANT FOR:", reqAny.user, reqAny.tenantId, reqAny.body?.restaurantId, reqAny.query?.restaurantId);
    let restaurantId = reqAny.user?.restaurantId || reqAny.tenantId || reqAny.body?.restaurantId || reqAny.query?.restaurantId;

    console.log("Found restaurantId:", restaurantId);
    if (restaurantId) {
      const rest = await Restaurant.findById(restaurantId);
      if (rest) return rest;
    }

    if (reqAny.user?.userId) {
      const { User } = await import('../users/user.model');
      const user = await User.findById(reqAny.user.userId).lean();
      if (user?.restaurantId) {
        const rest = await Restaurant.findById(user.restaurantId);
        if (rest) return rest;
      }
      const restByOwner = await Restaurant.findOne({ ownerId: reqAny.user.userId });
      if (restByOwner) return restByOwner;
    }

    // Single outlet fallback removed to fully support multi-tenant architecture

    return null;
  }

  static async toggleOnlineOrdering(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurant = await PublicController.resolveRestaurantFromReq(req);
      if (!restaurant) {
        return res.status(400).json({ success: false, message: 'Restaurant context is missing' });
      }

      const isEnabled = Boolean(req.body.enabled);
      const updateData: any = { isOnlineOrderingEnabled: isEnabled };

      if (isEnabled && !restaurant.onlineSlug) {
        const baseSlug = restaurant.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
        updateData.onlineSlug = await PublicController.generateUniqueSlug(Restaurant, baseSlug, 'onlineSlug');
      }

      const updated = await Restaurant.findByIdAndUpdate(
        restaurant._id,
        { $set: updateData },
        { returnDocument: 'after' }
      );

      res.status(200).json({
        success: true,
        data: updated
      });
    } catch (error) {
      next(error);
    }
  }

  static async toggleWaiterOrdering(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurant = await PublicController.resolveRestaurantFromReq(req);
      if (!restaurant) {
        return res.status(400).json({ success: false, message: 'Restaurant context is missing' });
      }

      const isEnabled = Boolean(req.body.enabled);
      const updateData: any = { isWaiterOrderingEnabled: isEnabled };

      if (isEnabled && !restaurant.waiterSlug) {
        const baseSlug = restaurant.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-waiter';
        updateData.waiterSlug = await PublicController.generateUniqueSlug(Restaurant, baseSlug, 'waiterSlug');
      }

      const updated = await Restaurant.findByIdAndUpdate(
        restaurant._id,
        { $set: updateData },
        { returnDocument: 'after' }
      );

      res.status(200).json({
        success: true,
        data: updated
      });
    } catch (error) {
      next(error);
    }
  }

  static async toggleBillingOrdering(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurant = await PublicController.resolveRestaurantFromReq(req);
      if (!restaurant) {
        return res.status(400).json({ success: false, message: 'Restaurant context is missing' });
      }

      const isEnabled = Boolean(req.body.enabled);
      const updateData: any = { isBillingEnabled: isEnabled };

      if (isEnabled && !restaurant.billingSlug) {
        const baseSlug = restaurant.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-billing';
        updateData.billingSlug = await PublicController.generateUniqueSlug(Restaurant, baseSlug, 'billingSlug');
      }

      const updated = await Restaurant.findByIdAndUpdate(
        restaurant._id,
        { $set: updateData },
        { returnDocument: 'after' }
      );

      res.status(200).json({
        success: true,
        data: updated
      });
    } catch (error) {
      next(error);
    }
  }

  static async toggleKds(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurant = await PublicController.resolveRestaurantFromReq(req);
      if (!restaurant) {
        return res.status(400).json({ success: false, message: 'Restaurant context is missing' });
      }

      const isEnabled = Boolean(req.body.enabled);
      const updateData: any = { isKdsEnabled: isEnabled };

      if (isEnabled && !restaurant.kdsSlug) {
        const baseSlug = restaurant.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-kds';
        updateData.kdsSlug = await PublicController.generateUniqueSlug(Restaurant, baseSlug, 'kdsSlug');
      }

      const updated = await Restaurant.findByIdAndUpdate(
        restaurant._id,
        { $set: updateData },
        { returnDocument: 'after' }
      );

      res.status(200).json({
        success: true,
        data: updated
      });
    } catch (error) {
      next(error);
    }
  }

  static async getKdsOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'kdsSlug')).lean();
      
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'KDS portal not found or disabled' });
      }

      const orders = await Order.find({ 
        restaurantId: restaurant._id, 
        orderStatus: { $in: [OrderStatus.PLACED, OrderStatus.PREPARING] },
        'items.0': { $exists: true }
      })
        .populate('tableId', 'name tableNumber')
        .sort({ createdAt: -1 })
        .lean();

      const kitchenOrders: any[] = orders.flatMap((order: any) => {
        if (order.kitchenBatches?.length) {
          return order.kitchenBatches
            .filter((batch: any) => batch.status === OrderStatus.PLACED || batch.status === OrderStatus.PREPARING)
            .map((batch: any) => ({
              ...order,
              _id: `${order._id}:${batch.batchId}`,
              parentOrderId: order._id,
              kitchenBatchId: batch.batchId,
              orderStatus: batch.status,
              items: batch.items
            }));
        }

        const items = order.pendingKitchenItems?.length ? order.pendingKitchenItems : order.items;
        return items.length > 0 ? [{ ...order, items }] : [];
      });

      res.status(200).json({ success: true, data: kitchenOrders });
    } catch (error) {
      next(error);
    }
  }

  static async updateKdsOrderStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, orderId } = req.params;
      const { status } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'kdsSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'KDS portal not found or disabled' });
      }

      const { OrderService } = await import('../orders/order.service');
      const order = req.body.batchId
        ? await OrderService.updateKitchenBatchStatus(restaurant._id.toString(), orderId as string, req.body.batchId, status as OrderStatus, null as any)
        : await OrderService.updateOrderStatus(restaurant._id.toString(), orderId as string, status as OrderStatus, null as any);

      res.status(200).json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  }

  static async getWaiterTables(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'waiterSlug')).lean();
      
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Waiter portal not found or disabled' });
      }

      const { Table } = await import('../tables/table.model');
      const tables = await Table.find({ restaurantId: restaurant._id, isActive: true }).sort({ tableNumber: 1 }).lean();

      res.status(200).json({ success: true, data: { restaurant: { name: restaurant.name, address: restaurant.address, phone: restaurant.phone, gstNumber: restaurant.gstNumber }, tables } });
    } catch (error) {
      next(error);
    }
  }

  static async getWaiterMenu(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'waiterSlug')).lean();
      
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Waiter portal not found or disabled' });
      }

      const categories = await Category.find({ restaurantId: restaurant._id, isDeleted: { $ne: true }, isActive: { $ne: false } }).sort({ displayOrder: 1 }).lean();
      const activeCategoryIds = categories.map(c => c._id);
      let dishes = await Dish.find({ 
        restaurantId: restaurant._id, 
        isDeleted: { $ne: true },
        categoryId: { $in: activeCategoryIds }
      })
        .populate('categoryId')
        .sort({ displayOrder: 1, createdAt: -1 })
        .lean();
        
      dishes = applyDynamicPricingToDishes(dishes, restaurant);

      res.status(200).json({ success: true, data: { categories, dishes } });
    } catch (error) {
      next(error);
    }
  }

  static async getWaiterTableOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'waiterSlug')).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Waiter portal not found or disabled' });
      }

      const order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      }).lean();

      res.status(200).json({ success: true, data: order || null });
    } catch (error) {
      next(error);
    }
  }

  static async placeWaiterTableOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      const { items } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'waiterSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Waiter portal not found or disabled' });
      }

      const { OrderService } = await import('../orders/order.service');

      // Check if table has active order, if not start one
      let order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      });

      if (!order) {
        order = await OrderService.startTableOrder(restaurant._id.toString(), tableId as string, null as any);
      }

      // Update items
      if (items && items.length > 0) {
        order = await OrderService.updateOrderItems(restaurant._id.toString(), order._id.toString(), items, null as any);
      }

      // Send to kitchen
      order = await OrderService.sendOrder(restaurant._id.toString(), order._id.toString(), null as any);

      res.status(200).json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  }

  static async generateWaiterBill(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'waiterSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Waiter portal not found or disabled' });
      }

      const order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      });

      if (!order) {
        return res.status(404).json({ success: false, message: 'No active order found for this table' });
      }

      // Payment mode is no longer selected at this stage

      if (order.billRequestStatus === 'REQUESTED' || order.billRequestStatus === 'APPROVED') {
        return res.status(200).json({ success: true, data: order, message: 'Bill request already sent to billing desk' });
      }

      order.billRequestStatus = 'REQUESTED';
      order.billRequestedAt = new Date();
      await order.save();

      try {
        const { emitToTenant } = await import('../../shared/utils/socket');
        emitToTenant(restaurant._id.toString(), 'bill_requested', { order });
      } catch (socketError) {
        console.error('Failed to emit bill request notification:', socketError);
      }

      res.status(200).json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  }

  static async getBillingMenu(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug')).lean();
      
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const categories = await Category.find({ restaurantId: restaurant._id, isDeleted: { $ne: true }, isActive: { $ne: false } }).sort({ displayOrder: 1 }).lean();
      const activeCategoryIds = categories.map(c => c._id);
      let dishes = await Dish.find({ 
        restaurantId: restaurant._id, 
        isDeleted: { $ne: true },
        categoryId: { $in: activeCategoryIds }
      })
        .populate('categoryId')
        .sort({ displayOrder: 1, createdAt: -1 })
        .lean();
        
      dishes = applyDynamicPricingToDishes(dishes, restaurant);

      res.status(200).json({ success: true, data: { restaurant: { name: restaurant.name, address: restaurant.address, phone: restaurant.phone, gstNumber: restaurant.gstNumber, logo: restaurant.logo, currency: restaurant.currency }, categories, dishes } });
    } catch (error) {
      next(error);
    }
  }

  static async processBillingSale(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const { items, paymentMethod, customerId, expectedTotal, idempotencyKey } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { BillingService } = await import('../billing/billing.service');
      
      // Pass restaurant._id and restaurant.ownerId (or string) as userId
      const userId = restaurant.ownerId || restaurant._id;

      const result = await BillingService.processSale(
        restaurant._id as any,
        userId as any,
        items,
        paymentMethod,
        customerId,
        expectedTotal,
        idempotencyKey
      );

      res.status(201).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  static async getBillingTables(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug')).lean();
      
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { Table } = await import('../tables/table.model');
      const tables = await Table.find({ restaurantId: restaurant._id, isActive: true }).sort({ tableNumber: 1 }).lean();
      
      const activeOrders = await Order.find({ 
        restaurantId: restaurant._id, 
        tableId: { $in: tables.map(t => t._id) },
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] }
      }).lean();

      res.status(200).json({ 
        success: true, 
        data: { 
          tables,
          activeOrders 
        } 
      });
    } catch (error) {
      next(error);
    }
  }

  static async getBillingTableOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      });

      res.status(200).json({ success: true, data: order || null });
    } catch (error) {
      next(error);
    }
  }

  private static async attachTableInfo(order: any) {
    if (!order) return order;
    const plain = typeof order.toObject === 'function' ? order.toObject() : { ...order };
    if (plain.tableName) return plain;
    if (plain.tableId) {
      if (typeof plain.tableId === 'object' && (plain.tableId.name || plain.tableId.tableNumber)) {
        plain.tableName = plain.tableId.name || `Table ${plain.tableId.tableNumber}`;
        plain.tableNumber = plain.tableId.tableNumber;
        return plain;
      }
      try {
        const { Table } = await import('../tables/table.model');
        const table = await Table.findById(plain.tableId).select('name tableNumber').lean();
        if (table) {
          plain.tableName = table.name || (table.tableNumber !== undefined ? `Table ${table.tableNumber}` : '');
          plain.tableNumber = table.tableNumber;
        }
      } catch {}
    }
    return plain;
  }

  private static async adjustOrderItemsAtBilling(
    restaurant: any,
    order: any,
    payload: { dishId?: string; dishName?: string; quantityChange?: number; removeAll?: boolean }
  ) {
    if (order.orderStatus === OrderStatus.COMPLETED || order.orderStatus === OrderStatus.CANCELLED) {
      throw new Error('Cannot modify a completed or cancelled order');
    }

    const { dishId, dishName, quantityChange = 0, removeAll = false } = payload;
    const itemIndex = (order.items || []).findIndex((item: any) => {
      if (dishId && item.dishId?.toString() === dishId.toString()) return true;
      if (dishName && item.dishName === dishName) return true;
      return false;
    });

    if (itemIndex === -1) {
      throw new Error('Item not found in this order');
    }

    const targetItem = order.items[itemIndex];
    const currentQty = Number(targetItem.quantity || 1);
    const delta = removeAll ? -currentQty : Number(quantityChange || 0);
    const newQty = currentQty + delta;

    if (delta < 0) {
      const removedQty = Math.min(currentQty, Math.abs(delta));
      if (!Array.isArray(order.removedItems)) {
        order.removedItems = [];
      }
      order.removedItems.push({
        dishId: targetItem.dishId,
        dishName: targetItem.dishName,
        quantity: removedQty,
        unitPrice: targetItem.unitPrice,
        taxRate: targetItem.taxRate ?? 5,
        lineTotal: Number((Number(targetItem.unitPrice || 0) * removedQty).toFixed(2)),
        removedAt: new Date(),
        reason: 'REMOVED_AT_BILLING',
      });
      order.orderActivity.push({
        action: 'ITEM_REMOVED_AT_BILLING',
        timestamp: new Date(),
        details: `Cashier removed ${removedQty}x ${targetItem.dishName}`,
      } as any);
    } else if (delta > 0) {
      order.orderActivity.push({
        action: 'ITEM_UPDATED_AT_BILLING',
        timestamp: new Date(),
        details: `Cashier increased ${targetItem.dishName} by ${delta}`,
      } as any);
    }

    if (newQty <= 0) {
      order.items.splice(itemIndex, 1);
    } else {
      order.items[itemIndex].quantity = newQty;
      order.items[itemIndex].lineTotal = Number((Number(order.items[itemIndex].unitPrice || 0) * newQty).toFixed(2));
    }

    // Keep pendingKitchenItems aligned if item was still pending
    if (Array.isArray(order.pendingKitchenItems) && order.pendingKitchenItems.length > 0 && delta < 0) {
      const pendingIdx = order.pendingKitchenItems.findIndex((p: any) =>
        (dishId && p.dishId?.toString() === dishId.toString()) || (dishName && p.dishName === dishName)
      );
      if (pendingIdx > -1) {
        const pNewQty = Number(order.pendingKitchenItems[pendingIdx].quantity || 0) + delta;
        if (pNewQty <= 0) {
          order.pendingKitchenItems.splice(pendingIdx, 1);
        } else {
          order.pendingKitchenItems[pendingIdx].quantity = pNewQty;
          order.pendingKitchenItems[pendingIdx].lineTotal = Number(
            (Number(order.pendingKitchenItems[pendingIdx].unitPrice || 0) * pNewQty).toFixed(2)
          );
        }
      }
    }

    // Recalculate totals cleanly
    order.subtotal = Number(
      (order.items || []).reduce((sum: number, item: any) => sum + Number(item.lineTotal || 0), 0).toFixed(2)
    );
    order.cgst = Number(
      (order.items || [])
        .reduce((sum: number, item: any) => sum + Number(((Number(item.lineTotal || 0) * ((item.taxRate ?? 5) / 2)) / 100).toFixed(2)), 0)
        .toFixed(2)
    );
    order.sgst = Number(
      (order.items || [])
        .reduce((sum: number, item: any) => sum + Number(((Number(item.lineTotal || 0) * ((item.taxRate ?? 5) / 2)) / 100).toFixed(2)), 0)
        .toFixed(2)
    );
    order.tax = Number((order.cgst + order.sgst).toFixed(2));
    order.total = Math.max(0, Number((order.subtotal + order.tax - Number(order.discount || 0)).toFixed(2)));

    await order.save();

    try {
      const { emitToTenant } = await import('../../shared/utils/socket');
      emitToTenant(restaurant._id.toString(), 'order_updated', { order });
    } catch {}

    return PublicController.attachTableInfo(order);
  }

  static async updateBillingTableOrderItems(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      const { dishId, dishName, quantityChange, removeAll } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const order = await Order.findOne({
        restaurantId: restaurant._id,
        tableId: tableId as string,
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] },
      });

      if (!order) {
        return res.status(404).json({ success: false, message: 'No active order found for this table' });
      }

      const updated = await PublicController.adjustOrderItemsAtBilling(restaurant, order, {
        dishId,
        dishName,
        quantityChange,
        removeAll,
      });

      res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      if (error?.message === 'Item not found in this order' || error?.message === 'Cannot modify a completed or cancelled order') {
        return res.status(400).json({ success: false, message: error.message });
      }
      next(error);
    }
  }

  static async updateBillingQrOrderItems(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, orderId } = req.params;
      const { dishId, dishName, quantityChange, removeAll } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const order = await Order.findOne({
        _id: orderId,
        restaurantId: restaurant._id,
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] },
      });

      if (!order) {
        return res.status(404).json({ success: false, message: 'Active QR order not found' });
      }

      const updated = await PublicController.adjustOrderItemsAtBilling(restaurant, order, {
        dishId,
        dishName,
        quantityChange,
        removeAll,
      });

      res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      if (error?.message === 'Item not found in this order' || error?.message === 'Cannot modify a completed or cancelled order') {
        return res.status(400).json({ success: false, message: error.message });
      }
      next(error);
    }
  }

  static async generateBillingBill(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      });

      if (!order) {
        return res.status(404).json({ success: false, message: 'No active order found for this table' });
      }

      if (order.billRequestStatus === 'APPROVED') {
        const enriched = await PublicController.attachTableInfo(order);
        return res.status(200).json({ success: true, data: enriched, message: 'Bill already generated for this table' });
      }

      if (order.billRequestStatus !== 'REQUESTED') {
        return res.status(400).json({ success: false, message: 'Bill has not been requested by the waiter' });
      }

      order.billRequestStatus = 'APPROVED';
      order.billApprovedAt = new Date();
      await order.save();

      const { emitToTenant } = await import('../../shared/utils/socket');
      emitToTenant(restaurant._id.toString(), 'order_status_updated', order);

      const enriched = await PublicController.attachTableInfo(order);
      res.status(200).json({ success: true, data: enriched });
    } catch (error) {
      next(error);
    }
  }

  static async settleWaiterBill(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      const { paymentMethod } = req.body;
      
      if (paymentMethod !== 'CASH' && paymentMethod !== 'ONLINE') {
        return res.status(400).json({ success: false, message: 'Payment method must be CASH or ONLINE' });
      }

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'waiterSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Waiter portal not found or disabled' });
      }

      const order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      });

      if (!order) {
        const sixtySecAgo = new Date(Date.now() - 60000);
        const recentlyCompleted = await Order.findOne({
          restaurantId: restaurant._id,
          tableId: tableId as string,
          orderStatus: OrderStatus.COMPLETED,
          updatedAt: { $gte: sixtySecAgo }
        }).sort({ updatedAt: -1 });

        if (recentlyCompleted) {
          return res.status(200).json({ success: true, data: recentlyCompleted, message: 'Table order was already settled' });
        }
        return res.status(404).json({ success: false, message: 'No active order found for this table' });
      }

      const { OrderService } = await import('../orders/order.service');
      const updatedOrder = await OrderService.updateOrderStatus(restaurant._id.toString(), order._id.toString(), OrderStatus.COMPLETED, null as any);
      
      updatedOrder.paymentStatus = PaymentStatus.PAID;
      updatedOrder.paymentMethod = paymentMethod;
      updatedOrder.billRequestStatus = 'APPROVED';
      await updatedOrder.save();

      // Free the table
      try {
        const { Table, TableStatus } = await import('../tables/table.model');
        const remainingActive = await Order.countDocuments({
          restaurantId: restaurant._id,
          tableId: order.tableId,
          orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] },
          _id: { $ne: order._id }
        });
        if (remainingActive === 0) {
          await Table.findByIdAndUpdate(order.tableId, { status: TableStatus.FREE });
        }
      } catch {}

      const { emitToTenant } = await import('../../shared/utils/socket');
      emitToTenant(restaurant._id.toString(), 'order_status_updated', updatedOrder);

      const enriched = await PublicController.attachTableInfo(updatedOrder);
      res.status(200).json({ success: true, data: enriched });
    } catch (error) {
      next(error);
    }
  }

  static async settleBillingTableOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      const { paymentMethod } = req.body;
      
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      });

      if (!order) {
        const sixtySecAgo = new Date(Date.now() - 60000);
        const recentlyCompleted = await Order.findOne({
          restaurantId: restaurant._id,
          tableId: tableId as string,
          orderStatus: OrderStatus.COMPLETED,
          updatedAt: { $gte: sixtySecAgo }
        }).sort({ updatedAt: -1 });

        if (recentlyCompleted) {
          const enrichedRecent = await PublicController.attachTableInfo(recentlyCompleted);
          return res.status(200).json({ success: true, data: enrichedRecent, message: 'Table order was already settled' });
        }
        return res.status(404).json({ success: false, message: 'No active order found for this table' });
      }

      const { OrderService } = await import('../orders/order.service');
      const updatedOrder = await OrderService.updateOrderStatus(restaurant._id.toString(), order._id.toString(), OrderStatus.COMPLETED, null as any);
      
      updatedOrder.paymentStatus = PaymentStatus.PAID;
      updatedOrder.paymentMethod = paymentMethod || 'CASH';
      await updatedOrder.save();

      // Free the table if no remaining active orders exist for this table
      try {
        const { Table, TableStatus } = await import('../tables/table.model');
        const remainingActive = await Order.countDocuments({
          restaurantId: restaurant._id,
          tableId: order.tableId,
          orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] },
          _id: { $ne: order._id }
        });
        if (remainingActive === 0) {
          await Table.findByIdAndUpdate(order.tableId, { status: TableStatus.FREE });
        }
      } catch {}

      const { emitToTenant } = await import('../../shared/utils/socket');
      emitToTenant(restaurant._id.toString(), 'order_status_updated', updatedOrder);

      const enriched = await PublicController.attachTableInfo(updatedOrder);
      res.status(200).json({ success: true, data: enriched });
    } catch (error) {
      next(error);
    }
  }

  static async toggleDishAvailability(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, dishId } = req.params;
      const { isAvailable } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const dish = await Dish.findOne({ _id: dishId, restaurantId: restaurant._id });
      if (!dish) {
        return res.status(404).json({ success: false, message: 'Dish not found' });
      }

      dish.isAvailable = isAvailable;
      await dish.save();

      try {
        const { emitToTenant } = await import('../../shared/utils/socket');
        emitToTenant(restaurant._id.toString(), 'dish_availability_changed', { 
          dishId: dish._id.toString(), 
          isAvailable: dish.isAvailable 
        });
      } catch (sockErr) {
        // Non-blocking socket emission
      }

      res.status(200).json({ success: true, data: dish });
    } catch (error) {
      next(error);
    }
  }

  static async getBillingOnlineOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug')).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const orders = await Order.find({
        restaurantId: restaurant._id,
        orderSource: OrderSource.ONLINE
      }).sort({ createdAt: -1 }).limit(100).lean();

      res.status(200).json({ success: true, data: orders });
    } catch (error) {
      next(error);
    }
  }

  static async settleBillingOnlineOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, orderId } = req.params;
      const { paymentMethod } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const order = await Order.findOne({
        _id: orderId,
        restaurantId: restaurant._id,
        orderSource: OrderSource.ONLINE
      });

      if (!order) {
        return res.status(404).json({ success: false, message: 'Online order not found' });
      }

      const { OrderService } = await import('../orders/order.service');
      const updatedOrder = await OrderService.updateOrderStatus(restaurant._id.toString(), order._id.toString(), OrderStatus.COMPLETED, null as any);

      updatedOrder.paymentStatus = PaymentStatus.PAID;
      updatedOrder.paymentMethod = paymentMethod || PaymentMethod.CASH;
      await updatedOrder.save();

      const { emitToTenant } = await import('../../shared/utils/socket');
      emitToTenant(restaurant._id.toString(), 'order_status_updated', { order: updatedOrder });

      res.status(200).json({ success: true, data: updatedOrder });
    } catch (error) {
      next(error);
    }
  }

  static async updateBillingOnlineOrderStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, orderId } = req.params;
      const { status } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { OrderService } = await import('../orders/order.service');
      const order = await OrderService.updateOrderStatus(restaurant._id.toString(), orderId as string, status as OrderStatus, null as any);

      res.status(200).json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  }

  static async toggleInventory(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurant = await PublicController.resolveRestaurantFromReq(req);
      if (!restaurant) {
        return res.status(400).json({ success: false, message: 'Restaurant context is missing' });
      }

      const isEnabled = Boolean(req.body.enabled);
      const updateData: any = { isInventoryEnabled: isEnabled };

      if (isEnabled && !restaurant.inventorySlug) {
        const baseSlug = restaurant.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-inventory';
        updateData.inventorySlug = await PublicController.generateUniqueSlug(Restaurant, baseSlug, 'inventorySlug');
      }

      const updated = await Restaurant.findByIdAndUpdate(
        restaurant._id,
        { $set: updateData },
        { returnDocument: 'after' }
      );

      res.status(200).json({
        success: true,
        data: updated
      });
    } catch (error) {
      next(error);
    }
  }

  static async getInventoryMenu(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'inventorySlug')).lean();
      
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Inventory portal not found or disabled' });
      }

      const { Ingredient } = await import('../ingredients/ingredient.model');
      const ingredients = await Ingredient.find({ restaurantId: restaurant._id }).sort({ name: 1 }).lean();

      res.status(200).json({ success: true, data: { restaurant: { name: restaurant.name, address: restaurant.address, logo: restaurant.logo, currency: restaurant.currency }, ingredients } });
    } catch (error) {
      next(error);
    }
  }

  static async processInventoryRestock(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const { items } = req.body; // Array of { ingredientId, quantity, unit, unitCost }

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'inventorySlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Inventory portal not found or disabled' });
      }

      if (!items || !items.length) {
        return res.status(400).json({ success: false, message: 'No items provided' });
      }

      const { Purchase } = await import('../purchases/purchase.model');
      const { Ingredient } = await import('../ingredients/ingredient.model');

      let subtotal = 0;
      const purchaseItems = items.map((item: any) => {
        const cost = Number(item.quantity) * Number(item.unitCost || 0);
        subtotal += cost;
        return {
          ingredientId: item.ingredientId,
          quantity: Number(item.quantity),
          unitCost: Number(item.unitCost || 0),
          unit: item.unit,
          lineTotal: cost
        };
      });
      
      const purchaseNumber = `PO-${Math.floor(100000 + Math.random() * 900000)}`;

      const purchase = new Purchase({
        restaurantId: restaurant._id,
        purchaseNumber,
        purchaseDate: new Date(),
        items: purchaseItems,
        subtotal: subtotal,
        tax: 0,
        total: subtotal,
        paymentStatus: 'PAID',
        notes: 'Inventory quick public adjustment',
        createdBy: restaurant.ownerId || restaurant._id,
      });

      await purchase.save();

      // Update ingredient stocks directly
      for (const item of purchaseItems) {
        const ingredient = await Ingredient.findOne({ _id: item.ingredientId, restaurantId: restaurant._id });
        if (ingredient) {
          ingredient.currentStock += item.quantity;
          await ingredient.save();
        }
      }

      res.status(201).json({ success: true, data: purchase });
    } catch (error) {
      next(error);
    }
  }

  static async toggleTableQr(req: Request, res: Response, next: NextFunction) {
    try {
      const restaurant = await PublicController.resolveRestaurantFromReq(req);
      if (!restaurant) {
        return res.status(400).json({ success: false, message: 'Restaurant context is missing' });
      }

      const isEnabled = Boolean(req.body.enabled);
      const updateData: any = { isTableQrEnabled: isEnabled };

      if (isEnabled && !restaurant.tableQrSlug) {
        const baseSlug = restaurant.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-qr';
        updateData.tableQrSlug = await PublicController.generateUniqueSlug(Restaurant, baseSlug, 'tableQrSlug');
      }

      const updated = await Restaurant.findByIdAndUpdate(
        restaurant._id,
        { $set: updateData },
        { returnDocument: 'after' }
      );

      res.status(200).json({
        success: true,
        data: updated
      });
    } catch (error) {
      next(error);
    }
  }

  static async getTableQrMenu(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'tableQrSlug')).lean();
      
      if (!restaurant || !restaurant.isTableQrEnabled) {
        return res.status(404).json({ success: false, message: 'Table QR ordering not found or disabled' });
      }

      const { Table } = await import('../tables/table.model');
      const table = await Table.findOne({ _id: tableId, restaurantId: restaurant._id }).lean();
      if (!table) {
        return res.status(404).json({ success: false, message: 'Table not found' });
      }

      const categories = await Category.find({ restaurantId: restaurant._id, isDeleted: { $ne: true }, isActive: { $ne: false } }).sort({ displayOrder: 1 }).lean();
      const activeCategoryIds = categories.map(c => c._id);
      let dishes = await Dish.find({ 
        restaurantId: restaurant._id, 
        isDeleted: { $ne: true },
        categoryId: { $in: activeCategoryIds }
      })
        .populate('categoryId')
        .sort({ displayOrder: 1, createdAt: -1 })
        .lean();
        
      dishes = applyDynamicPricingToDishes(dishes, restaurant);

      // Fetch active order for this table if customer already placed items
      const activeOrder = await Order.findOne({
        restaurantId: restaurant._id,
        tableId: tableId as string,
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] }
      }).lean();

      res.status(200).json({ 
        success: true, 
        data: { 
          restaurant: { 
            name: restaurant.name, 
            address: restaurant.address, 
            phone: restaurant.phone, 
            gstNumber: restaurant.gstNumber, 
            logo: restaurant.logo, 
            currency: restaurant.currency 
          }, 
          table, 
          categories, 
          dishes,
          activeOrder
        } 
      });
    } catch (error) {
      next(error);
    }
  }

  static async placeTableQrOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, tableId } = req.params;
      const { items, expectedTotal } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'tableQrSlug'));
      if (!restaurant || !restaurant.isTableQrEnabled) {
        return res.status(404).json({ success: false, message: 'Table QR ordering not found or disabled' });
      }

      const { Table } = await import('../tables/table.model');
      const table = await Table.findOne({ _id: tableId, restaurantId: restaurant._id }).lean();
      if (!table) {
        return res.status(404).json({ success: false, message: 'Table not found' });
      }

      if (!items || items.length === 0) {
        return res.status(400).json({ success: false, message: 'Cannot place an empty order' });
      }

      const { Dish } = await import('../dishes/dish.model');
      const orderItems: any[] = [];

      const activeCategories = await Category.find({ restaurantId: restaurant._id, isDeleted: { $ne: true }, isActive: { $ne: false } }).select('_id');
      const activeCatIds = new Set(activeCategories.map(c => c._id.toString()));

      for (const item of items) {
        const dish = await Dish.findOne({ _id: item.dishId, restaurantId: restaurant._id }).lean();
        if (dish && dish.isAvailable && (!dish.categoryId || activeCatIds.has(dish.categoryId.toString()))) {
          const qty = Number(item.quantity || item.quantityChange || 1);
          const unitPrice = calculateDynamicPrice(Number(dish.price || 0), restaurant);
          const taxRate = 5;
          orderItems.push({
            dishId: dish._id,
            dishName: dish.name,
            quantity: qty,
            unitPrice,
            taxRate,
            lineTotal: Number((unitPrice * qty).toFixed(2))
          });
        }
      }

      if (orderItems.length === 0) {
        return res.status(400).json({ success: false, message: 'No valid dishes found in order' });
      }

      // Price mismatch check for new items
      if (expectedTotal !== undefined) {
        const newSubtotal = orderItems.reduce((sum: number, item: any) => sum + item.lineTotal, 0);
        const newTax = Number((newSubtotal * 0.05).toFixed(2));
        const newTotal = Number((newSubtotal + newTax).toFixed(2));
        if (Math.abs(newTotal - expectedTotal) > 0.01) {
          return res.status(409).json({ success: false, message: 'Price mismatch. The menu prices have updated. Please refresh the menu and try again.' });
        }
      }

      const { OrderService } = await import('../orders/order.service');

      // Check if table has active order, if not start one
      let order = await Order.findOne({ 
        restaurantId: restaurant._id, 
        tableId: tableId as string, 
        orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] } 
      });

      if (!order) {
        order = await OrderService.startTableOrder(restaurant._id.toString(), tableId as string, null as any);
      }

      // Aggregate newly ordered items with existing active table order items
      const currentItems = order.items || [];
      for (const newItem of orderItems) {
        const existingIndex = currentItems.findIndex(
          (i: any) => i.dishId?.toString() === newItem.dishId?.toString() || i.dishName === newItem.dishName
        );
        if (existingIndex >= 0) {
          currentItems[existingIndex].quantity += newItem.quantity;
          currentItems[existingIndex].lineTotal = Number(
            (currentItems[existingIndex].unitPrice * currentItems[existingIndex].quantity).toFixed(2)
          );
        } else {
          currentItems.push(newItem as any);
        }
      }

      order.items = currentItems as any;
      order.pendingKitchenItems = orderItems as any;
      order.kitchenBatches = [
        ...(order.kitchenBatches || []),
        {
          batchId: new mongoose.Types.ObjectId().toString(),
          items: orderItems,
          status: OrderStatus.PLACED,
          createdAt: new Date()
        }
      ] as any;
      order.subtotal = Number(order.items.reduce((sum: number, item: any) => sum + (item.lineTotal || 0), 0).toFixed(2));
      order.cgst = Number((order.subtotal * 0.025).toFixed(2));
      order.sgst = Number((order.subtotal * 0.025).toFixed(2));
      order.tax = Number((order.cgst + order.sgst).toFixed(2));
      order.total = Number((order.subtotal + order.tax - (order.discount || 0)).toFixed(2));
      order.orderSource = OrderSource.TABLE_QR;
      order.orderStatus = OrderStatus.PLACED;

      order.orderActivity.push({
        action: 'ORDER_SENT',
        timestamp: new Date(),
        details: `Customer added QR items for ${table.name || 'Table ' + table.tableNumber}`
      } as any);

      await order.save();

      // Emit real-time notifications
      try {
        const { emitToTenant } = await import('../../shared/utils/socket');
        emitToTenant(restaurant._id.toString(), 'order_sent', { order });
        emitToTenant(restaurant._id.toString(), 'new_qr_order', { order });
        emitToTenant(restaurant._id.toString(), 'order_updated', { order });
      } catch (sockErr) {
        console.error('Failed to emit QR order socket notification:', sockErr);
      }

      // Populate tableId for response
      await order.populate('tableId', 'name tableNumber');

      res.status(200).json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  }
  static async getBillingQrTableOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug')).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const orders = await Order.find({
        restaurantId: restaurant._id,
        orderSource: OrderSource.TABLE_QR,
        orderStatus: { $in: [OrderStatus.PLACED, OrderStatus.PREPARING, OrderStatus.READY] },
        'items.0': { $exists: true }
      })
        .populate('tableId', 'name tableNumber')
        .sort({ createdAt: -1 })
        .lean();

      const kitchenOrders: any[] = orders.flatMap((order: any) => {
        if (order.kitchenBatches?.length) {
          return order.kitchenBatches
            .filter((batch: any) => batch.status === OrderStatus.PLACED || batch.status === OrderStatus.PREPARING)
            .map((batch: any) => ({
              ...order,
              _id: `${order._id}:${batch.batchId}`,
              parentOrderId: order._id,
              kitchenBatchId: batch.batchId,
              orderStatus: batch.status,
              items: batch.items
            }));
        }

        const items = order.pendingKitchenItems?.length ? order.pendingKitchenItems : order.items;
        return items.length > 0 ? [{ ...order, items }] : [];
      });

      res.status(200).json({ success: true, data: kitchenOrders });
    } catch (error) {
      next(error);
    }
  }

  static async settleBillingQrTableOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, orderId } = req.params;
      const { paymentMethod } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const order = await Order.findOne({ _id: orderId, restaurantId: restaurant._id });
      if (!order) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      order.paymentMethod = paymentMethod || order.paymentMethod;
      order.paymentStatus = PaymentStatus.PAID;
      order.orderStatus = OrderStatus.COMPLETED;
      await order.save();

      await order.populate('tableId', 'name tableNumber');

      // Free the table
      try {
        const { Table } = await import('../tables/table.model');
        const { TableStatus } = await import('../tables/table.model');
        const remainingActive = await Order.countDocuments({
          restaurantId: restaurant._id,
          tableId: order.tableId,
          orderStatus: { $nin: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] },
          _id: { $ne: order._id }
        });
        if (remainingActive === 0) {
          await Table.findByIdAndUpdate(order.tableId, { status: TableStatus.FREE });
        }
      } catch {}

      res.status(200).json({ success: true, data: order });
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // BILLING HISTORY & PREVIOUS BILLS
  // ==========================================
  static async getBillingHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug')).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { Bill } = await import('../billing/bill.model');
      const bills = await Bill.find({ restaurantId: restaurant._id })
        .sort({ createdAt: -1 })
        .limit(150)
        .lean();

      const orderIds = bills.map(b => b.orderId).filter(Boolean);
      const orders = await Order.find({
        restaurantId: restaurant._id,
        _id: { $in: orderIds }
      }).lean();
      const orderMap = new Map(orders.map(o => [o._id.toString(), o]));

      const completedOrders = await Order.find({
        restaurantId: restaurant._id,
        isDeleted: { $ne: true },
        orderStatus: OrderStatus.COMPLETED
      })
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();

      const { Table } = await import('../tables/table.model');
      const tables = await Table.find({ restaurantId: restaurant._id }).select('_id name tableNumber').lean();
      const tableMap = new Map(
        tables.map((t: any) => [
          t._id.toString(),
          {
            tableName: t.name || (t.tableNumber !== undefined ? `Table ${t.tableNumber}` : ''),
            tableNumber: t.tableNumber,
          },
        ])
      );

      const historyList: any[] = [];
      const seenOrderIds = new Set<string>();

      for (const b of bills) {
        const matchedOrder = b.orderId ? orderMap.get(b.orderId.toString()) : null;
        if (matchedOrder?.isDeleted) continue;
        if (b.orderId) seenOrderIds.add(b.orderId.toString());
        const tableInfo = matchedOrder?.tableId ? tableMap.get(matchedOrder.tableId.toString()) : undefined;

        historyList.push({
          _id: b._id,
          billId: b._id,
          orderId: b.orderId,
          billNumber: b.billNumber,
          orderNumber: matchedOrder?.orderNumber || b.billNumber,
          createdAt: b.createdAt || b.issuedAt,
          items: b.items || matchedOrder?.items || [],
          subtotal: b.subtotal,
          discount: b.discount || 0,
          tax: b.tax,
          cgst: b.cgst,
          sgst: b.sgst,
          total: b.total,
          paymentMethod: b.paymentMethod,
          paymentStatus: b.paymentStatus,
          status: b.status,
          customerInfo: matchedOrder?.customerInfo,
          tableName: (matchedOrder as any)?.tableName || tableInfo?.tableName || '',
          tableNumber: tableInfo?.tableNumber,
          orderSource: matchedOrder?.orderSource || 'IN_STORE'
        });
      }

      for (const o of completedOrders) {
        if (!seenOrderIds.has(o._id.toString())) {
          const tableInfo = o.tableId ? tableMap.get(o.tableId.toString()) : undefined;
          historyList.push({
            _id: o._id,
            orderId: o._id,
            billNumber: o.orderNumber,
            orderNumber: o.orderNumber,
            createdAt: o.createdAt,
            items: o.items || [],
            subtotal: o.subtotal,
            discount: o.discount || 0,
            tax: o.tax,
            cgst: o.cgst,
            sgst: o.sgst,
            total: o.total,
            paymentMethod: o.paymentMethod || 'CASH',
            paymentStatus: o.paymentStatus || 'PAID',
            status: 'ACTIVE',
            customerInfo: o.customerInfo,
            tableName: (o as any).tableName || tableInfo?.tableName || '',
            tableNumber: tableInfo?.tableNumber,
            orderSource: o.orderSource || 'IN_STORE'
          });
        }
      }

      historyList.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      res.status(200).json({
        success: true,
        data: historyList
      });
    } catch (error) {
      next(error);
    }
  }

  static async sendBillToCustomerWhatsApp(req: Request, res: Response, next: NextFunction) {
    let tempPdfPath = '';
    try {
      const { slug } = req.params;
      const { phone, orderId, billId } = req.body;

      if (!phone || !String(phone).trim()) {
        return res.status(400).json({ success: false, message: 'Customer WhatsApp phone number is required.' });
      }

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug')).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { Bill } = await import('../billing/bill.model');
      let billDoc: any = null;
      let orderDoc: any = null;

      if (billId && mongoose.Types.ObjectId.isValid(String(billId))) {
        billDoc = await Bill.findOne({ _id: billId, restaurantId: restaurant._id }).lean();
        if (billDoc?.orderId) {
          orderDoc = await Order.findOne({ _id: billDoc.orderId, restaurantId: restaurant._id }).lean();
        }
      }

      if (!orderDoc && orderId && mongoose.Types.ObjectId.isValid(String(orderId))) {
        orderDoc = await Order.findOne({ _id: orderId, restaurantId: restaurant._id }).lean();
        if (orderDoc && !billDoc) {
          billDoc = await Bill.findOne({ orderId: orderDoc._id, restaurantId: restaurant._id }).lean();
        }
      }

      if (!orderDoc && !billDoc) {
        return res.status(404).json({ success: false, message: 'Order or bill not found for this restaurant.' });
      }

      let tableName = '';
      const tableId = orderDoc?.tableId;
      if (tableId) {
        const { Table } = await import('../tables/table.model');
        const tbl = await Table.findById(tableId).select('name tableNumber').lean();
        if (tbl) {
          tableName = tbl.name || (tbl.tableNumber !== undefined ? `Table ${tbl.tableNumber}` : '');
        }
      }

      const billNumber = billDoc?.billNumber || orderDoc?.orderNumber || 'BILL';
      const orderNumber = orderDoc?.orderNumber || billDoc?.billNumber || billNumber;
      const rawItems = (billDoc?.items?.length ? billDoc.items : orderDoc?.items) || [];
      const items = rawItems.map((it: any) => ({
        name: it.dishName || it.name || 'Item',
        unitPrice: Number(it.unitPrice || it.price || 0),
        quantity: Number(it.quantity || 1),
        lineTotal: Number(it.lineTotal ?? Number(it.unitPrice || it.price || 0) * Number(it.quantity || 1)),
      }));

      const subtotal = Number(billDoc?.subtotal ?? orderDoc?.subtotal ?? 0);
      const discount = Number(billDoc?.discount ?? orderDoc?.discount ?? 0);
      const tax = Number(billDoc?.tax ?? orderDoc?.tax ?? 0);
      const cgst = Number(billDoc?.cgst ?? orderDoc?.cgst ?? tax / 2);
      const sgst = Number(billDoc?.sgst ?? orderDoc?.sgst ?? tax / 2);
      const total = Number(billDoc?.total ?? orderDoc?.total ?? Math.max(0, subtotal + tax - discount));
      const paymentMethod = billDoc?.paymentMethod || orderDoc?.paymentMethod || 'CASH';
      const billDateObj = new Date(billDoc?.createdAt || orderDoc?.createdAt || Date.now());
      const tz = restaurant.timezone || 'Asia/Kolkata';
      const billDateStr = billDateObj.toLocaleString('en-IN', {
        timeZone: tz,
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });

      const itemsLines = items
        .map(
          (it: any, idx: number) =>
            `${idx + 1}. *${it.name}* — ${it.quantity} × ₹${it.unitPrice.toFixed(2)} = *₹${it.lineTotal.toFixed(2)}*`
        )
        .join('\n');

      const receiptText =
        `🧾 *${(restaurant.name || 'RESTAURANT').toUpperCase()}*\n` +
        (restaurant.address ? `📍 ${restaurant.address}\n` : '') +
        (restaurant.phone ? `📞 ${restaurant.phone}\n` : '') +
        (restaurant.gstNumber ? `GSTIN: ${restaurant.gstNumber}\n` : '') +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `*Bill No:* ${billNumber}\n` +
        `*Order No:* ${orderNumber}\n` +
        (tableName ? `*Table No:* ${tableName}\n` : '') +
        `*Date:* ${billDateStr}\n` +
        `*Payment Mode:* ${paymentMethod}\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `*ITEMS:*\n${itemsLines}\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `Subtotal: ₹${subtotal.toFixed(2)}\n` +
        (discount > 0 ? `Discount: -₹${discount.toFixed(2)}\n` : '') +
        `CGST: ₹${cgst.toFixed(2)}\n` +
        `SGST: ₹${sgst.toFixed(2)}\n` +
        `*GRAND TOTAL: ₹${total.toFixed(2)}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `Thanks for visiting *${restaurant.name}*! See you again! 🙏`;

      tempPdfPath = path.join(os.tmpdir(), `bill-${billNumber.replace(/[^a-zA-Z0-9_-]/g, '')}-${Date.now()}.pdf`);
      let pdfReady = false;
      try {
        const { PdfService } = await import('../notifications/pdf.service');
        await PdfService.generateCustomerBillPdf(
          {
            restaurantName: restaurant.name,
            restaurantAddress: restaurant.address,
            restaurantPhone: restaurant.phone,
            gstNumber: restaurant.gstNumber,
            billNumber,
            orderNumber,
            billDate: billDateStr,
            tableName,
            paymentMethod,
            items,
            subtotal,
            discount,
            cgst,
            sgst,
            tax,
            total,
          },
          tempPdfPath
        );
        pdfReady = true;
      } catch (pdfErr) {
        console.warn('[WhatsApp Customer Bill] PDF generation failed, sending text receipt:', pdfErr);
      }

      const { WhatsAppService } = await import('../notifications/whatsapp.service');
      await WhatsAppService.sendMessage(
        restaurant._id.toString(),
        String(phone).trim(),
        receiptText,
        pdfReady ? tempPdfPath : undefined
      );

      return res.status(200).json({
        success: true,
        message: `Bill ${billNumber} sent to WhatsApp (${String(phone).trim()}) successfully!`,
      });
    } catch (error: any) {
      const msg = error?.message || 'Failed to send bill on WhatsApp';
      if (
        /not linked|not connected|phone number/i.test(msg)
      ) {
        return res.status(400).json({ success: false, message: msg });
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

  // ==========================================
  // DRINKS TAB & INVENTORY MANAGEMENT
  // ==========================================
  static async getBillingDrinks(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug')).lean();
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { DrinkItem } = await import('../drinks/drink.model');
      const drinks = await DrinkItem.find({
        restaurantId: restaurant._id,
        isDeleted: { $ne: true }
      }).sort({ category: 1, name: 1 }).lean();

      res.status(200).json({
        success: true,
        data: {
          restaurant: {
            name: restaurant.name,
            address: restaurant.address,
            phone: restaurant.phone,
            gstNumber: restaurant.gstNumber,
            logo: restaurant.logo,
            currency: restaurant.currency
          },
          drinks
        }
      });
    } catch (error) {
      next(error);
    }
  }

  static async addBillingDrink(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const { name, price, category, currentStock, unit, cost, minStock } = req.body;

      if (!name || price === undefined || price === null) {
        return res.status(400).json({ success: false, message: 'Drink name and price are required' });
      }

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { DrinkItem, DrinkStockLog } = await import('../drinks/drink.model');
      const stock = Math.max(0, Number(currentStock || 0));

      const newDrink = new DrinkItem({
        restaurantId: restaurant._id,
        name: name.trim(),
        price: Number(price),
        category: category?.trim() || 'Drinks',
        currentStock: stock,
        unit: unit?.trim() || 'bottle',
        cost: Number(cost || 0),
        minStock: Number(minStock || 5),
        isAvailable: stock > 0
      });

      await newDrink.save();

      if (stock > 0) {
        await DrinkStockLog.create({
          restaurantId: restaurant._id,
          drinkId: newDrink._id,
          drinkName: newDrink.name,
          type: 'RESTOCK',
          quantityChange: stock,
          stockAfter: stock,
          notes: 'Initial stock on creation'
        });
      }

      res.status(201).json({ success: true, data: newDrink });
    } catch (error) {
      next(error);
    }
  }

  static async updateBillingDrink(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, drinkId } = req.params;
      const { name, price, category, unit, cost, minStock, isAvailable, currentStock } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { DrinkItem } = await import('../drinks/drink.model');
      const drink = await DrinkItem.findOne({ _id: drinkId, restaurantId: restaurant._id });
      if (!drink) {
        return res.status(404).json({ success: false, message: 'Drink item not found' });
      }

      if (name !== undefined) drink.name = name.trim();
      if (price !== undefined) drink.price = Number(price);
      if (category !== undefined) drink.category = category.trim();
      if (unit !== undefined) drink.unit = unit.trim();
      if (cost !== undefined) drink.cost = Number(cost);
      if (minStock !== undefined) drink.minStock = Number(minStock);
      if (isAvailable !== undefined) drink.isAvailable = Boolean(isAvailable);
      if (currentStock !== undefined) drink.currentStock = Math.max(0, Number(currentStock));

      await drink.save();

      res.status(200).json({ success: true, data: drink });
    } catch (error) {
      next(error);
    }
  }

  static async deleteBillingDrink(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug, drinkId } = req.params;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { DrinkItem } = await import('../drinks/drink.model');
      const drink = await DrinkItem.findOne({ _id: drinkId, restaurantId: restaurant._id });
      if (!drink) {
        return res.status(404).json({ success: false, message: 'Drink item not found' });
      }

      drink.isDeleted = true;
      await drink.save();

      res.status(200).json({ success: true, message: 'Drink item deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  static async restockBillingDrink(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const { drinkId, quantityToAdd, notes, items } = req.body;

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { DrinkItem, DrinkStockLog } = await import('../drinks/drink.model');

      const restockList: { drinkId: string; quantityToAdd: number; notes?: string }[] = [];
      if (items && Array.isArray(items)) {
        restockList.push(...items);
      } else if (drinkId && quantityToAdd !== undefined) {
        restockList.push({ drinkId, quantityToAdd: Number(quantityToAdd), notes });
      }

      if (restockList.length === 0) {
        return res.status(400).json({ success: false, message: 'No items provided for restocking' });
      }

      const updatedDrinks = [];
      for (const item of restockList) {
        const qty = Number(item.quantityToAdd || 0);
        if (qty <= 0) continue;

        const updated = await DrinkItem.findOneAndUpdate(
          { _id: item.drinkId, restaurantId: restaurant._id },
          { 
            $inc: { currentStock: qty },
            $set: { isAvailable: true }
          },
          { returnDocument: 'after' }
        );

        if (updated) {
          updatedDrinks.push(updated);
          await DrinkStockLog.create({
            restaurantId: restaurant._id,
            drinkId: updated._id,
            drinkName: updated.name,
            type: 'RESTOCK',
            quantityChange: qty,
            stockAfter: updated.currentStock,
            notes: item.notes || notes || 'Restocked via Drinks Portal'
          });
        }
      }

      res.status(200).json({
        success: true,
        message: `Successfully restocked ${updatedDrinks.length} item(s)`,
        data: updatedDrinks
      });
    } catch (error) {
      next(error);
    }
  }

  static async processDrinksSale(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const { items, subtotal, discount, tax, cgst, sgst, total, paymentMethod, customerInfo, notes, idempotencyKey } = req.body;

      if (!items || !items.length) {
        return res.status(400).json({ success: false, message: 'No items provided for the bill' });
      }

      const restaurant = await Restaurant.findOne(PublicController.getRestaurantSlugFilter(slug, 'billingSlug'));
      if (!restaurant) {
        return res.status(404).json({ success: false, message: 'Billing portal not found or disabled' });
      }

      const { Bill, BillStatus } = await import('../billing/bill.model');

      if (idempotencyKey) {
        const existingOrder = await Order.findOne({ restaurantId: restaurant._id, idempotencyKey });
        if (existingOrder) {
          const existingBill = await Bill.findOne({ restaurantId: restaurant._id, orderId: existingOrder._id });
          return res.status(200).json({ success: true, data: { order: existingOrder, bill: existingBill } });
        }
      }

      // Rapid duplicate check (15s window)
      const parsedTotal = Number(Number(total || 0).toFixed(2));
      const fifteenSecAgo = new Date(Date.now() - 15000);
      const recentDrinksOrder = await Order.findOne({
        restaurantId: restaurant._id,
        orderStatus: OrderStatus.COMPLETED,
        total: parsedTotal,
        createdAt: { $gte: fifteenSecAgo },
        'orderActivity.action': 'DRINKS_BILL_GENERATED'
      }).sort({ createdAt: -1 });

      if (recentDrinksOrder && recentDrinksOrder.items.length === (items || []).length) {
        const recentBill = await Bill.findOne({ restaurantId: restaurant._id, orderId: recentDrinksOrder._id });
        console.warn('[DrinksSale] Rapid duplicate drinks sale detected within 15s. Returning existing bill.');
        return res.status(200).json({ success: true, data: { order: recentDrinksOrder, bill: recentBill } });
      }

      const { DrinkItem, DrinkStockLog } = await import('../drinks/drink.model');

      // 1. Decrement inventory stock atomically for each drink item sold
      for (const item of items) {
        if (item.drinkId) {
          const qty = Number(item.quantity || 1);
          const updated = await DrinkItem.findOneAndUpdate(
            { _id: item.drinkId, restaurantId: restaurant._id },
            { $inc: { currentStock: -qty } },
            { returnDocument: 'after' }
          );

          if (updated) {
            if (updated.currentStock <= 0) {
              updated.isAvailable = false;
              await updated.save();
            }

            await DrinkStockLog.create({
              restaurantId: restaurant._id,
              drinkId: updated._id,
              drinkName: updated.name,
              type: 'SALE',
              quantityChange: -qty,
              stockAfter: updated.currentStock,
              notes: notes || 'Sold via Drinks Tab'
            });
          }
        }
      }

      // 2. Generate sequential order and bill numbers
      const { SequenceService } = await import('../shared/sequence.service');
      let orderNumber: string;
      let billNumber: string;
      try {
        orderNumber = await SequenceService.getNextOrderNumber(restaurant._id);
      } catch {
        orderNumber = `DRK-${Date.now().toString().slice(-6)}`;
      }
      try {
        billNumber = await SequenceService.getNextBillNumber(restaurant._id);
      } catch {
        billNumber = `INV-${Date.now().toString().slice(-6)}`;
      }

      // 3. Prepare order items
      const orderItems = items.map((it: any) => ({
        dishId: it.drinkId ? new mongoose.Types.ObjectId(it.drinkId) : new mongoose.Types.ObjectId(),
        dishName: it.name || it.dishName || 'Drink',
        quantity: Number(it.quantity || 1),
        unitPrice: Number(it.unitPrice || 0),
        taxRate: Number(it.taxRate || 0),
        lineTotal: Number(it.lineTotal || (Number(it.unitPrice || 0) * Number(it.quantity || 1)))
      }));

      const finalSubtotal = Number(Number(subtotal || 0).toFixed(2));
      const finalDiscount = Number(Number(discount || 0).toFixed(2));
      const finalCgst = Number(Number(cgst || 0).toFixed(2));
      const finalSgst = Number(Number(sgst || 0).toFixed(2));
      const finalTax = Number(Number(tax !== undefined ? tax : (finalCgst + finalSgst)).toFixed(2));
      const finalTotal = Number(Number(total || (finalSubtotal - finalDiscount + finalTax)).toFixed(2));

      // 4. Create and save Order
      const order = new Order({
        restaurantId: restaurant._id,
        orderNumber,
        items: orderItems,
        subtotal: finalSubtotal,
        discount: finalDiscount,
        tax: finalTax,
        cgst: finalCgst,
        sgst: finalSgst,
        total: finalTotal,
        paymentMethod: paymentMethod || PaymentMethod.CASH,
        paymentStatus: PaymentStatus.PAID,
        orderStatus: OrderStatus.COMPLETED,
        orderSource: OrderSource.IN_STORE,
        inventoryConsumed: true,
        customerInfo: customerInfo || {},
        createdBy: restaurant.ownerId || restaurant._id,
        idempotencyKey,
        orderActivity: [{
          action: 'DRINKS_BILL_GENERATED',
          userId: restaurant.ownerId || restaurant._id,
          timestamp: new Date(),
          details: `Drinks Bill ${billNumber} generated via ${paymentMethod || 'CASH'}`
        }]
      });
      await order.save();

      // 5. Create and save Bill
      // 5. Create and save Bill
      const bill = new Bill({
        restaurantId: restaurant._id,
        billNumber,
        orderId: order._id,
        items: orderItems,
        subtotal: finalSubtotal,
        discount: finalDiscount,
        tax: finalTax,
        cgst: finalCgst,
        sgst: finalSgst,
        total: finalTotal,
        paymentMethod: paymentMethod || PaymentMethod.CASH,
        paymentStatus: PaymentStatus.PAID,
        status: BillStatus.ACTIVE,
        issuedBy: restaurant.ownerId || restaurant._id,
        idempotencyKey
      });
      await bill.save();

      try {
        const { emitToTenant } = await import('../../shared/utils/socket');
        emitToTenant(restaurant._id.toString(), 'bill_generated', { order, bill });
      } catch {}

      res.status(201).json({
        success: true,
        data: {
          order,
          bill
        }
      });
    } catch (error) {
      next(error);
    }
  }

}