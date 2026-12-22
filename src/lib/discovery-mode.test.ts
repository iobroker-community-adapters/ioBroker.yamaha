import { DISCOVERY_MODES, discoveryModeOf } from "./discovery-mode";
import { SettingsError } from "./start-failure";

describe("discoveryModeOf", () => {
  it("takes every mode the settings offer", () => {
    expect(DISCOVERY_MODES.map(discoveryModeOf)).toEqual(["auto", "always", "never"]);
  });

  it("searches automatically where the setting is missing or emptied", () => {
    expect([undefined, null, ""].map(discoveryModeOf)).toEqual(["auto", "auto", "auto"]);
  });

  it("refuses anything else as a settings error that names the value", () => {
    for (const value of ["sometimes", "Auto", 1, false, ["auto"]]) {
      expect(() => discoveryModeOf(value)).toThrow(SettingsError);
    }
    expect(() => discoveryModeOf("sometimes")).toThrow('The network search is set to "sometimes"');
  });
});
