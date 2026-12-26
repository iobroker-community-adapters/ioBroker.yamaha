import type { ControllerLog } from "./controller";
import { LogOnce } from "./log-once";

/** The problems of one device, each said once: every line names the device, every key belongs to it. */
export interface ProblemLog {
  /**
   * Say a problem: a warning the first time and when its kind changed, a debug line otherwise.
   *
   * @param key what the problem belongs to — the datapoint, or a function of the device
   * @param text the line, without the device
   * @param kind what decides "the same problem again"; the text when not given
   */
  report(key: string, text: string, kind?: string): void;
  /**
   * The problem is over: one info line when it was said as a warning, a debug line otherwise.
   *
   * @param key the key of the report
   * @param text the line, without the device
   */
  recovered(key: string, text: string): void;
}

/**
 * The fleet's {@link LogOnce} on a log without an `error` level (the controllers' log surface has none).
 *
 * @param log the log to write to — read at every line, so it may exist later than this call
 * @returns the memory of what was said
 */
export function logOnceOn(log: ControllerLog): LogOnce {
  return new LogOnce({
    debug: message => log.debug(message),
    info: message => log.info(message),
    warn: message => log.warn(message),
    error: message => log.warn(message),
  });
}

/**
 * The problem log of one device.
 *
 * @param deviceId the id-safe device id
 * @param log the adapter log
 * @param once what was already said — the adapter's own, so a device that reconnects does not start anew
 * @returns the device's problem log
 */
export function problemLog(deviceId: string, log: ControllerLog, once: LogOnce = logOnceOn(log)): ProblemLog {
  return {
    report: (key, text, kind) => {
      once.report(`${deviceId}.${key}`, `${deviceId}: ${text}`, { kind });
    },
    recovered: (key, text) => {
      once.recovered(`${deviceId}.${key}`, `${deviceId}: ${text}`);
    },
  };
}
