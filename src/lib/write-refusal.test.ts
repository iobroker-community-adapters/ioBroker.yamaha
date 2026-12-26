import { HttpStatusError } from "./util";
import { failedWrite, refusalReason } from "./write-refusal";
import { XmlRefusalError } from "./xml/protocol";
import { YxcRefusalError, YxcTransportError } from "./yxc/http-client";
import { YncaRefusalError } from "./ynca/client-like";

// The reason decides whether a refusal is news (#662), so it names neither the command nor the value.
describe("why the device said no, in its protocol's words", () => {
  test.each([
    ["MusicCast", new YxcRefusalError("/main/setVolume?volume=67", 5), "response_code 5: Guarded"],
    ["MusicCast, a code without a name", new YxcRefusalError("/main/setVolume?volume=67", 77), "response_code 77"],
    ["XML", new XmlRefusalError("<Main_Zone><Volume>-470</Volume>", 4), "RC=4"],
    ["XML, an empty answer", new XmlRefusalError("<Main_Zone>"), "empty response"],
    ["YNCA, not now", new YncaRefusalError("@MAIN:VOL=-47.0", "restricted"), "@RESTRICTED"],
    ["YNCA, unknown", new YncaRefusalError("@MAIN:LISTCURSOR=Up", "undefined"), "@UNDEFINED"],
    ["an HTTP status", new HttpStatusError("device refused /main/setVolume?volume=67 (HTTP 503)", 503), "HTTP 503"],
  ])("%s", (_protocol, error, reason) => {
    expect(refusalReason(error)).toBe(reason);
    expect(failedWrite(error)).toEqual({ refused: reason });
  });

  test("a request nobody answered is no refusal", () => {
    for (const error of [new YxcTransportError("/main/setVolume", new Error("timeout")), new Error("ECONNRESET")]) {
      expect(refusalReason(error)).toBeUndefined();
      expect(failedWrite(error)).toBe("unavailable");
    }
  });
});
