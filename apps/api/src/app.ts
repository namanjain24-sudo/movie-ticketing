import express, { type Express } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './env';
import { logger } from './logger';
import { errorHandler, notFoundHandler } from './http/error-handler';
import { globalLimiter } from './middleware/rate-limit';
import { authRouter } from './modules/auth/auth.routes';
import { usersRouter } from './modules/users/users.routes';
import { healthRouter } from './modules/health/health.routes';
import { catalogRouter } from './modules/catalog/catalog.routes';
import { eventsRouter } from './modules/events/events.routes';
import { supportRouter } from './modules/support/support.routes';
import { reviewsRouter } from './modules/reviews/reviews.routes';
import { holdsRouter } from './modules/holds/holds.routes';
import { promosRouter } from './modules/promos/promos.routes';
import { loyaltyRouter } from './modules/loyalty/loyalty.routes';
import { plansRouter } from './modules/plans/plans.routes';
import { rewardsRouter } from './modules/rewards/rewards.routes';
import { concessionsRouter } from './modules/concessions/concessions.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { bookingsRouter } from './modules/bookings/bookings.routes';
import { chaosRouter } from './modules/chaos/chaos.routes';
import { setWebhookDelivery } from './modules/payments/gateway';
import { handleWebhook } from './modules/payments/payments.service';

declare global {
  namespace Express {
    interface Request {
      /** Set by the JSON parser's verify hook, for webhook signature checks. */
      rawBody?: Buffer;
    }
  }
}

/**
 * The mock gateway calls back in-process rather than over a socket, so tests
 * and the load test exercise the real signature check and the real
 * deduplication without needing a listening server. Swapping in a hosted
 * provider replaces this with genuine inbound HTTP and changes nothing else.
 */
setWebhookDelivery(async (_event, rawBody, signature) => {
  await handleWebhook(rawBody, signature);
});

export function createApp(): Express {
  const app = express();

  // Behind a proxy (Render, Fly, nginx) so rate limiting sees the real client IP.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(helmet());
  // The seat map is the largest response in the system: 2,000 seats is roughly
  // 300 KB of JSON, and it is the first thing a phone on mobile data asks for.
  // gzip takes it to a fraction of that, which matters more here than the CPU
  // it costs.
  app.use(compression());
  app.use(
    cors({
      origin: env.corsOrigins.length > 0 ? env.corsOrigins : true,
      credentials: true,
    }),
  );
  app.use(
    express.json({
      limit: '1mb',
      // Webhook signatures are computed over the exact bytes the gateway sent,
      // so the parsed object is not enough: re-serialising would change key
      // order and whitespace and every signature would fail.
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use(pinoHttp({ logger }));
  app.use(globalLimiter);

  // Health is the one thing a browser on another origin is meant to be able to
  // fetch, so it opts out of helmet's `Cross-Origin-Resource-Policy:
  // same-origin`.
  //
  // The marketing site pings `/health/live` the moment somebody lands on it,
  // to start Render waking while they read — the difference between a 6 second
  // sign-in and a 55 second one. helmet's default made the browser refuse the
  // response, so every visit logged
  //
  //     net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin (corp-not-same-origin)
  //
  // in the network panel. The fetch is `no-cors` and fire-and-forget, so the
  // warm-up is not obviously lost — but "not obviously" is a poor foundation
  // for the one thing standing between a visitor and a minute of waiting, and
  // a red line on every page load is exactly the sort of thing that gets
  // explained away twice and then believed.
  //
  // Nothing here is worth protecting: the two responses are `{"status":"ok"}`
  // with an uptime and a database up/down. Every other route keeps the default.
  app.use('/health', (_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  });
  app.use('/health', healthRouter);
  app.use('/v1/auth', authRouter);
  app.use('/v1/users', usersRouter);
  app.use('/v1', catalogRouter);
  app.use('/v1', eventsRouter);
  app.use('/v1', supportRouter);
  app.use('/v1', reviewsRouter);
  app.use('/v1', holdsRouter);
  app.use('/v1', promosRouter);
  app.use('/v1', loyaltyRouter);
  app.use('/v1', rewardsRouter);
  app.use('/v1', plansRouter);
  app.use('/v1', concessionsRouter);
  app.use('/v1', paymentsRouter);
  app.use('/v1/bookings', bookingsRouter);

  // Never in production: `env.ts` refuses to boot if the flag is set there.
  if (env.CHAOS_CONTROLS_ENABLED) {
    logger.warn('Chaos controls are enabled at /v1/_chaos');
    app.use('/v1/_chaos', chaosRouter);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
