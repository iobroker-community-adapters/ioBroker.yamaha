import { HttpStatusError } from "./util";
import { XmlRefusalError } from "./xml/protocol";
import { YXC_RESPONSE_CODES, YxcRefusalError } from "./yxc/http-client";
import { YncaRefusalError } from "./ynca/client-like";
import type { WriteOutcome } from "./lifecycle/multi-transport-handle";

/**
 * Why the device said no, in its protocol's own words and WITHOUT the command or the value — the reason decides whether
 * the same refusal is said again (#662: a volume written every five minutes to a receiver in standby).
 *
 * @param e the error a command ended with
 * @returns the reason, undefined when nobody answered (an outage is a state, not a refusal)
 */
export function refusalReason(e: unknown): string | undefined {
  if (e instanceof YxcRefusalError) {
    const meaning = YXC_RESPONSE_CODES[e.code];
    return `response_code ${e.code}${meaning ? `: ${meaning}` : ""}`;
  }
  if (e instanceof XmlRefusalError) {
    return e.code === undefined ? "empty response" : `RC=${e.code}`;
  }
  if (e instanceof YncaRefusalError) {
    return `@${e.verdict.toUpperCase()}`;
  }
  return e instanceof HttpStatusError ? `HTTP ${e.statusCode}` : undefined;
}

/**
 * What a failed command means for the write: the device's no with its reason, or nobody answered.
 *
 * @param e the error the command ended with
 * @returns the refusal, or `unavailable`
 */
export function failedWrite(e: unknown): WriteOutcome {
  const refused = refusalReason(e);
  return refused === undefined ? "unavailable" : { refused };
}
