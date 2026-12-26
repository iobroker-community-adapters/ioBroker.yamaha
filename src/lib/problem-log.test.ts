import { logOnceOn, problemLog } from "./problem-log";

function lines(): { said: string[]; log: Parameters<typeof logOnceOn>[0] } {
  const said: string[] = [];
  return {
    said,
    log: {
      debug: m => void said.push(`debug ${m}`),
      info: m => void said.push(`info ${m}`),
      warn: m => void said.push(`warn ${m}`),
    },
  };
}

describe("problemLog", () => {
  test("names the device in every line and keeps two devices apart", () => {
    const { said, log } = lines();
    const once = logOnceOn(log);
    problemLog("living", log, once).report("volume", "refused", "guarded");
    problemLog("kitchen", log, once).report("volume", "refused", "guarded");
    problemLog("living", log, once).report("volume", "refused", "guarded");
    problemLog("living", log, once).recovered("volume", "accepted");
    expect(said).toEqual([
      "warn living: refused",
      "warn kitchen: refused",
      "debug living: refused",
      "info living: accepted",
    ]);
  });

  test("the kind decides what is the same problem, not the text", () => {
    const { said, log } = lines();
    const problems = problemLog("living", log);
    problems.report("volume", "refused -47", "guarded");
    problems.report("volume", "refused -46", "guarded");
    problems.report("volume", "refused -46", "invalid");
    expect(said).toEqual(["warn living: refused -47", "debug living: refused -46", "warn living: refused -46"]);
  });

  test("a log without an error level takes an error line as a warning", () => {
    const { said, log } = lines();
    logOnceOn(log).report("x", "broken", { level: "error" });
    expect(said).toEqual(["warn broken"]);
  });
});
