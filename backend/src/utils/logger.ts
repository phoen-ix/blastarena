// fleet-copy: reclaim@42aebf4 backend/src/utils/logger.ts
import pino from 'pino';

// Reads the environment directly rather than getConfig(): modules log at import time and
// during boot, before loadConfig() has run.
export const logger = pino({
  // docker compose passes an unset variable as '': that means the default too.
  level: process.env.LOG_LEVEL === undefined || process.env.LOG_LEVEL === '' ? 'info' : process.env.LOG_LEVEL,
  transport:
    process.env.NODE_ENV === 'development' ? { target: 'pino-pretty', options: { colorize: true } } : undefined,
});
