"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.logger = exports.Logger = exports.LogLevel = void 0;
var LogLevel;
(function (LogLevel) {
    LogLevel[LogLevel["DEBUG"] = 0] = "DEBUG";
    LogLevel[LogLevel["INFO"] = 1] = "INFO";
    LogLevel[LogLevel["WARN"] = 2] = "WARN";
    LogLevel[LogLevel["ERROR"] = 3] = "ERROR";
})(LogLevel || (exports.LogLevel = LogLevel = {}));
class Logger {
    constructor(prefix, minLevel = LogLevel.INFO) {
        this.prefix = prefix;
        this.minLevel = minLevel;
    }
    debug(msg, ...args) {
        if (this.minLevel <= LogLevel.DEBUG) {
            console.log(`[${this.prefix}][DEBUG] ${msg}`, ...args);
        }
    }
    info(msg, ...args) {
        if (this.minLevel <= LogLevel.INFO) {
            console.log(`[${this.prefix}][INFO] ${msg}`, ...args);
        }
    }
    warn(msg, ...args) {
        if (this.minLevel <= LogLevel.WARN) {
            console.warn(`[${this.prefix}][WARN] ${msg}`, ...args);
        }
    }
    error(msg, ...args) {
        if (this.minLevel <= LogLevel.ERROR) {
            console.error(`[${this.prefix}][ERROR] ${msg}`, ...args);
        }
    }
}
exports.Logger = Logger;
exports.logger = new Logger('CodeStudio');
