"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const Logger_1 = require("../src/utils/Logger");
describe('Logger', () => {
    let consoleSpy;
    let warnSpy;
    let errorSpy;
    beforeEach(() => {
        consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => { });
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => { });
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });
    it('can be constructed with a prefix and log level', () => {
        expect(() => new Logger_1.Logger('Test', Logger_1.LogLevel.INFO)).not.toThrow();
    });
    it('info() calls console.log with prefix tag', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.INFO);
        log.info('hello world');
        expect(consoleSpy).toHaveBeenCalledTimes(1);
        expect(consoleSpy.mock.calls[0][0]).toContain('[MyModule]');
        expect(consoleSpy.mock.calls[0][0]).toContain('hello world');
    });
    it('warn() calls console.warn', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.WARN);
        log.warn('something off');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][0]).toContain('[WARN]');
    });
    it('error() calls console.error', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.ERROR);
        log.error('boom');
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toContain('[ERROR]');
    });
    it('debug() calls console.log once (not twice)', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.DEBUG);
        log.debug('trace msg');
        expect(consoleSpy).toHaveBeenCalledTimes(1);
    });
    it('suppresses debug at INFO level', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.INFO);
        log.debug('should be suppressed');
        expect(consoleSpy).not.toHaveBeenCalled();
    });
    it('suppresses info at WARN level', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.WARN);
        log.info('should be suppressed');
        expect(consoleSpy).not.toHaveBeenCalled();
    });
    it('suppresses warn and info at ERROR level', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.ERROR);
        log.info('suppressed');
        log.warn('suppressed');
        expect(consoleSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
    });
    it('forwards extra args to console.log', () => {
        const log = new Logger_1.Logger('MyModule', Logger_1.LogLevel.DEBUG);
        const obj = { key: 'value' };
        log.debug('with extra', obj);
        expect(consoleSpy.mock.calls[0]).toContain(obj);
    });
});
