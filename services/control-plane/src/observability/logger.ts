import { format, transports, createLogger } from 'winston';

export function buildLogger() {
  const isProd = process.env.NODE_ENV === 'production';
  const level = process.env.LOG_LEVEL ?? (isProd ? 'info' : 'debug');

  return createLogger({
    level,
    format: format.combine(
      format.timestamp(),
      format.errors({ stack: true }),
      isProd ? format.json() : format.colorize({ all: true }),
      isProd ? format.json() : format.printf(({ timestamp, level, message, ...rest }) => {
        const meta = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : '';
        return `${timestamp} ${level} ${message}${meta}`;
      }),
    ),
    transports: [new transports.Console()],
  });
}
