import './shared/utils/sentry'; // Must be first
import app from './app';
import { connectDatabase } from './config/database';
import { env } from './config/env';
import { logger } from './shared/utils/logger';

import cronService from './modules/notifications/cron.service';

const startServer = async () => {
  try {
    await connectDatabase();

    // Start background services (non-blocking)
    cronService.start();
    import('./modules/notifications/whatsapp.service')
      .then(({ WhatsAppService }) => WhatsAppService.restoreAllSessions())
      .catch((err) => {
        logger.error(err, 'Failed to restore WhatsApp sessions on startup:');
      });


    const { createServer } = await import('http');
    const { initSocket } = await import('./shared/utils/socket');

    const httpServer = createServer(app);
    initSocket(httpServer);

    httpServer.listen(env.PORT, () => {
      logger.info(`🚀 Server running in ${env.NODE_ENV} mode on port ${env.PORT}`);
    });

    const shutdown = async (signal: string) => {
      logger.info(`${signal} received, shutting down gracefully...`);
      try {
        const { WhatsAppService } = await import('./modules/notifications/whatsapp.service');
        await WhatsAppService.gracefulShutdown();
      } catch (err) {
        logger.error(err, 'Error during WhatsApp graceful shutdown:');
      }
      httpServer.close(() => {
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    };

    process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
    process.once('SIGINT', () => { void shutdown('SIGINT'); });
  } catch (error) {
    logger.error(error, 'Failed to start server:');
    process.exit(1);
  }
};

startServer();
