import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import path from 'node:path';
import { env } from './server/config/env.ts';
import { closeAppPool } from './server/db/tenantContext.ts';
import {
  corsMiddleware,
  requestIdMiddleware,
  securityHeadersMiddleware,
} from './server/middleware/security.ts';
import { errorHandlerMiddleware } from './server/middleware/errorHandler.ts';
import { apiRouter } from './server/routes/api.ts';

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(requestIdMiddleware);
  app.use(securityHeadersMiddleware);
  app.use(corsMiddleware);
  app.use(cookieParser());

  // Capture exact raw UTF-8 HTTP body so Cashfree webhook HMAC verification uses untouched bytes.
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf.toString('utf8');
      },
    }),
  );

  app.use('/api/v1', apiRouter);

  if (!env.isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.use(errorHandlerMiddleware);

  const server = app.listen(env.port, '0.0.0.0', () => {
    console.log(`BEGFLOW 2.0 server listening on http://0.0.0.0:${env.port} (${env.nodeEnv})`);
  });

  const shutdown = async () => {
    server.close();
    await closeAppPool();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('Failed to start BEGFLOW 2.0 server:', err);
  process.exit(1);
});
