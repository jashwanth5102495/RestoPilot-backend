import * as Sentry from '@sentry/node';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import { env } from './config/env';
import { logger } from './shared/utils/logger';

import rateLimit from 'express-rate-limit';
import { errorHandler } from './middleware/error.middleware';
import authRoutes from './modules/auth/auth.routes';
import categoryRoutes from './modules/categories/category.routes';
import dishRoutes from './modules/dishes/dish.routes';
import ingredientRoutes from './modules/ingredients/ingredient.routes';
import inventoryRoutes from './modules/inventory/inventory.routes';
import billingRoutes from './modules/billing/billing.routes';
import setupRoutes from './modules/setup/setup.routes';
import subscriptionRoutes from './modules/subscription/subscription.routes';
import adminRoutes from './modules/admin/admin.routes';
import publicRoutes from './modules/public/public.routes';
import restaurantRoutes from './modules/restaurants/restaurant.routes';
import orderRoutes from './modules/orders/order.routes';
import recipeRoutes from './modules/recipes/recipe.routes';
import supplierRoutes from './modules/suppliers/supplier.routes';
import purchaseRoutes from './modules/purchases/purchase.routes';

const app = express();
app.set('trust proxy', 1);

// Middlewares
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps, curl, server-to-server) or any host
    callback(null, true);
  },
  credentials: true,
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Request ID Middleware
app.use((req: Request, res: Response, next: NextFunction) => {
  const reqId = req.headers['x-request-id'] || uuidv4();
  (req as any).id = reqId as string;
  res.setHeader('X-Request-ID', (req as any).id);
  if (process.env.SENTRY_DSN) Sentry.setTag('reqId', (req as any).id);
  next();
});

// Structured Logging with Pino
app.use(pinoHttp({
  logger,
  genReqId: (req) => (req as any).id,
  customProps: (req, res) => {
    return {
      environment: env.NODE_ENV
    }
  },
  serializers: {
    req: (req) => {
      return {
        id: (req as any).id,
        method: req.method,
        url: req.url,
      }
    }
  }
}));

// Health Check
app.get('/health', (req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: 'restopilot-api',
    timestamp: new Date().toISOString(),
  });
});

app.get('/ready', (req: Request, res: Response) => {
  const isDbConnected = mongoose.connection.readyState === 1;
  if (!isDbConnected) {
    return res.status(503).json({
      status: 'error',
      service: 'restopilot-api',
      database: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
  res.status(200).json({
    status: 'ready',
    service: 'restopilot-api',
    database: 'connected',
    timestamp: new Date().toISOString(),
  });
});

// Routes — ZERO rate limits applied across all routes for unlimited simultaneous table orders
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/categories', categoryRoutes);
app.use('/api/v1/dishes', dishRoutes);
app.use('/api/v1/ingredients', ingredientRoutes);
app.use('/api/v1/inventory', inventoryRoutes);
app.use('/api/v1/billing', billingRoutes);
app.use('/api/v1/setup', setupRoutes);
app.use('/api/v1/subscription', subscriptionRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/public', publicRoutes);
app.use('/api/v1/restaurants', restaurantRoutes);
app.use('/api/v1/orders', orderRoutes);
app.use('/api/v1/recipes', recipeRoutes);
app.use('/api/v1/suppliers', supplierRoutes);
import tableRoutes from './modules/tables/table.routes';
import staffRoutes from './modules/users/staff.routes';
import backupRoutes from './modules/backup/backup.routes';
import notificationRoutes from './modules/notifications/notification.routes';
import otaRoutes from './modules/notifications/ota.routes';

// ...
app.use('/api/v1/purchases', purchaseRoutes);
app.use('/api/v1/tables', tableRoutes);
app.use('/api/v1/staff', staffRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/ota', otaRoutes);
app.use('/api/v1', backupRoutes);

app.use('/api/v1', (req: Request, res: Response) => {
  res.status(404).json({ success: false, message: 'API Route Not Found' });
});

// Sentry Request Error Handler (Must be before our custom error handler)
Sentry.setupExpressErrorHandler(app);

// Global Error Handler
app.use(errorHandler);

export default app;

