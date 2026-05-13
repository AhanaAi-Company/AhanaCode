export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3
}

export class Logger {
  constructor(private prefix: string, private minLevel: LogLevel = LogLevel.INFO) {}

  debug(msg: string, ...args: unknown[]): void {
    if (this.minLevel <= LogLevel.DEBUG) {
      console.log(`[${this.prefix}][DEBUG] ${msg}`, ...args);
    }
  }

  info(msg: string, ...args: unknown[]): void {
    if (this.minLevel <= LogLevel.INFO) {
      console.log(`[${this.prefix}][INFO] ${msg}`, ...args);
    }
  }

  warn(msg: string, ...args: unknown[]): void {
    if (this.minLevel <= LogLevel.WARN) {
      console.warn(`[${this.prefix}][WARN] ${msg}`, ...args);
    }
  }

  error(msg: string, ...args: unknown[]): void {
    if (this.minLevel <= LogLevel.ERROR) {
      console.error(`[${this.prefix}][ERROR] ${msg}`, ...args);
    }
  }
}

export const logger = new Logger('CodeStudio');