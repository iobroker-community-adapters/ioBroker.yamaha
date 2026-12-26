import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MEDIA_STATE } from "../catalog/media-state";
import { HttpStatusError } from "../util";
import {
  assertXmlOk,
  definiteXmlBody,
  isPermanentXmlRefusal,
  XmlRefusalError,
  encodeGet,
  encodePut,
  parseBasicStatus,
  parseDescriptor,
  sleepStep,
  sleepWire,
  parseInputList,
  parseInputLabels,
  parseInputSources,
  parsePlayInfo,
  parseReturnCode,
  parseSceneList,
  parseSystemConfig,
  parsePresetList,
  parseTunerInfo,
  presetSlotNumber,
  descriptorPuts,
  padInner,
  zonePad,
} from "./protocol";

/**
 * A real device answer from `__fixtures__` (System/Config captures of four generations).
 *
 * @param name the fixture file name
 * @returns the body
 */
const readFixture = (name: string): string => readFileSync(join(__dirname, "__fixtures__", name), "utf8");

describe("parseSystemConfig — what a classic receiver declares about itself", () => {
  test("a 2020 receiver: identity, two zones, 19 feature flags, 20 named inputs", () => {
    const config = parseSystemConfig(readFixture("system-config-rx-v6a.xml"));
    expect(config).toMatchObject({ model: "RX-V6A", systemId: "00000000", version: "1.80/3.14" });
    expect(config.zones).toEqual({ Main_Zone: true, Zone_2: true, Zone_3: false, Zone_4: false });
    expect(config.features).toMatchObject({
      Tuner: false,
      DAB: true,
      Spotify: true,
      JUKE: false,
      Alexa: false,
      USB: true,
    });
    expect(Object.keys(config.features ?? {})).toHaveLength(19);
    expect(Object.keys(config.inputNames ?? {})).toHaveLength(20);
    expect(config.inputNames).toMatchObject({
      HDMI_1: "HDMI1",
      AUDIO_5: "AUDIO5",
      NET_RADIO: "NET RADIO",
      MusicCast_Link: "MusicCast Link",
    });
  });

  test("a 2017 single-zone receiver declares no second zone and 13 inputs incl. AUX", () => {
    const config = parseSystemConfig(readFixture("system-config-htr-4069.xml"));
    expect(config.zones).toEqual({ Main_Zone: true, Zone_2: false, Zone_3: false, Zone_4: false });
    expect(config.inputNames).toMatchObject({ AUX: "AUX", AV_4: "AV4" });
    expect(Object.keys(config.inputNames ?? {})).toHaveLength(13);
    expect(config.version).toBe("1.23/2.40");
  });

  test("a 2015 receiver carries the user's own input names, not the factory ones", () => {
    const config = parseSystemConfig(readFixture("system-config-rx-s601d.xml"));
    expect(config.inputNames?.HDMI_1).toBe("Kodi");
    expect(config.features).toMatchObject({ DAB: true, Tuner: false, MusicCast_Link: true });
  });

  test("the 2008 generation declares only the model and its two-part firmware — no zones, no features, no names", () => {
    const config = parseSystemConfig(readFixture("system-config-rx-v3900.xml"));
    expect(config.model).toBe("RX-V3900");
    expect(config.systemId).toBe("0CE4E483");
    expect(config.version).toBe("Y.0125.0205/V119");
    expect(config.zones).toBeUndefined();
    expect(config.features).toBeUndefined();
    expect(config.inputNames).toBeUndefined();
  });

  test("a malformed body yields an empty declaration, never a throw", () => {
    expect(parseSystemConfig('<YAMAHA_AV rsp="GET" RC="0"><System><Config></Config></System></YAMAHA_AV>')).toEqual({});
    expect(parseSystemConfig("")).toEqual({});
  });
});

describe("encodePut / encodeGet", () => {
  test("wraps an inner command in the YAMAHA_AV PUT envelope for a zone", () => {
    expect(encodePut("Main_Zone", "<Power_Control><Power>On</Power></Power_Control>")).toBe(
      '<YAMAHA_AV cmd="PUT"><Main_Zone><Power_Control><Power>On</Power></Power_Control></Main_Zone></YAMAHA_AV>',
    );
  });

  test("builds a Basic_Status GET request for a zone", () => {
    expect(encodeGet("Main_Zone", "<Basic_Status>GetParam</Basic_Status>")).toBe(
      '<YAMAHA_AV cmd="GET"><Main_Zone><Basic_Status>GetParam</Basic_Status></Main_Zone></YAMAHA_AV>',
    );
  });
});

describe("parseBasicStatus", () => {
  test("parses sound program, pure direct and sleep from an extended Basic_Status", () => {
    const xml =
      "<Surround><Program_Sel><Current><Sound_Program>Movie</Sound_Program></Current></Program_Sel></Surround>" +
      "<Sound_Video><Pure_Direct><Mode>On</Mode></Pure_Direct></Sound_Video>" +
      "<Power_Control><Sleep>30 min</Sleep></Power_Control>";
    const status = parseBasicStatus(xml);
    expect(status.soundProgram).toBe("Movie");
    expect(status.pureDirect).toBe(true);
    expect(status.sleep).toBe("30 min");
  });

  test("extracts power, volume (dB), mute and input from a Basic_Status response", () => {
    const xml = `<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Basic_Status>
      <Power_Control><Power>On</Power></Power_Control>
      <Volume><Lvl><Val>-300</Val><Exp>1</Exp><Unit>dB</Unit></Lvl><Mute>Off</Mute></Volume>
      <Input><Input_Sel>HDMI1</Input_Sel></Input>
    </Basic_Status></Main_Zone></YAMAHA_AV>`;
    expect(parseBasicStatus(xml)).toEqual({
      dialect: "classic",
      power: true,
      volume: -30,
      mute: false,
      input: "HDMI1",
    });
  });

  test("returns only the fields the response carries", () => {
    const xml =
      "<YAMAHA_AV><Main_Zone><Basic_Status><Power_Control><Power>Standby</Power></Power_Control></Basic_Status></Main_Zone></YAMAHA_AV>";
    expect(parseBasicStatus(xml)).toEqual({ power: false });
  });

  test("parses straight, direct and adaptive DRC (rxv + openHAB paths)", () => {
    const xml =
      "<Surround><Program_Sel><Current><Straight>On</Straight></Current></Program_Sel></Surround>" +
      "<Sound_Video><Direct><Mode>Off</Mode></Direct><Adaptive_DRC>Auto</Adaptive_DRC></Sound_Video>";
    const status = parseBasicStatus(xml);
    expect(status.straight).toBe(true);
    expect(status.direct).toBe(false);
    expect(status.adaptiveDrc).toBe(true);
    expect(status.volume).toBeUndefined();
  });

  // The dialogue level is a bare number on every device that reports it — the <Val> form the old
  // test invented is on none (audit 2026-09-24, D9). Fragments verbatim from the captures.
  test("reads the dialogue level the way the devices report it", () => {
    // HTR-4069 (openHAB capture, Main_Zone Basic_Status).
    expect(parseBasicStatus("<Dialogue_Adjust> <Dialogue_Lvl>1</Dialogue_Lvl> </Dialogue_Adjust>").dialogueLevel).toBe(
      1,
    );
    // RX-V6A (device capture 2026-09-01).
    const v6a =
      "<Dialogue_Adjust><Dialogue_Lift>2</Dialogue_Lift><Dialogue_Lvl>0</Dialogue_Lvl>" +
      "<DTS_Dialogue_Control>0</DTS_Dialogue_Control></Dialogue_Adjust>";
    expect(parseBasicStatus(v6a).dialogueLevel).toBe(0);
    expect(parseBasicStatus(v6a).volume).toBeUndefined();
  });

  test("parses tone, subwoofer trim and extra-bass/YPAO toggles (soef paths the predecessor exposed)", () => {
    const xml =
      "<Sound_Video><Tone><Bass><Val>30</Val></Bass><Treble><Val>-20</Val></Treble></Tone>" +
      "<Extra_Bass>Auto</Extra_Bass><YPAO_Volume>Off</YPAO_Volume></Sound_Video>" +
      "<Volume><Subwoofer_Trim><Val>10</Val></Subwoofer_Trim></Volume>";
    const s = parseBasicStatus(xml);
    expect(s.bass).toBe(3);
    expect(s.treble).toBe(-2);
    expect(s.subwooferTrim).toBe(1);
    expect(s.extraBass).toBe(true); // Auto -> on
    expect(s.ypaoVolume).toBe(false); // Off -> off
    expect(s.volume).toBeUndefined(); // Subwoofer_Trim's <Val> must not be read as the volume
  });

  test("parses HDMI outputs, party and dialogue lift (predecessor paths)", () => {
    const xml =
      "<Sound_Video><HDMI><Output><OUT_1>On</OUT_1><OUT_2>Off</OUT_2></Output></HDMI>" +
      "<Dialogue_Adjust><Dialogue_Lift>3</Dialogue_Lift></Dialogue_Adjust></Sound_Video>" +
      "<Party_Info>On</Party_Info>";
    const s = parseBasicStatus(xml);
    expect(s.hdmiOut1).toBe(true);
    expect(s.hdmiOut2).toBe(false);
    expect(s.dialogueLift).toBe(3);
    expect(s.party).toBe(true);
  });

  // RX-A2060: `OUT_n_Info` with On/Off/Unavailable (audit 2026-09-29, D10).
  test("reads OUT_n_Info too, and Unavailable as no value", () => {
    const s = parseBasicStatus(
      "<Sound_Video><HDMI><Output><OUT_1_Info>Unavailable</OUT_1_Info><OUT_2_Info>On</OUT_2_Info></Output></HDMI></Sound_Video>",
    );
    expect(s.hdmiOut1).toBeUndefined();
    expect(s.hdmiOut2).toBe(true);
  });

  test("returns nothing for a malformed response", () => {
    expect(parseBasicStatus("not xml")).toEqual({});
  });
});

describe("return codes (the device's own verdict)", () => {
  test("parses the RC attribute from a response envelope", () => {
    expect(parseReturnCode('<YAMAHA_AV rsp="PUT" RC="0"></YAMAHA_AV>')).toBe(0);
    expect(parseReturnCode('<YAMAHA_AV rsp="GET" RC="2"><Tuner><Play_Info></Play_Info></Tuner></YAMAHA_AV>')).toBe(2);
    expect(parseReturnCode("<no-envelope/>")).toBeUndefined();
  });

  test("assertXmlOk passes RC=0 through and throws on a refusal or an empty body", () => {
    const ok = '<YAMAHA_AV rsp="PUT" RC="0"></YAMAHA_AV>';
    expect(assertXmlOk(ok, "x")).toBe(ok);
    // Captured RX-V6A behaviour: RC="2" for a node the model does not carry.
    expect(() => assertXmlOk('<YAMAHA_AV rsp="GET" RC="2"></YAMAHA_AV>', "<Tuner> Play_Info")).toThrow("RC=2");
    // Unknown nodes answer a bodyless HTTP 400 — an empty body is a refusal too.
    expect(() => assertXmlOk("", "<X/>")).toThrow("empty response");
    // A body without an RC attribute (some GET answers) is not a refusal.
    expect(assertXmlOk("<Model_Name>RX-V771</Model_Name>", "x")).toBe("<Model_Name>RX-V771</Model_Name>");
  });

  // A refusal is told from a lost connection by its TYPE, carrying the return code — the controller read the
  // message text before (review 2026-10-05, E).
  test("a refusal is an XmlRefusalError with its return code; an empty answer has none", () => {
    const refused = ((): unknown => {
      try {
        assertXmlOk('<YAMAHA_AV rsp="PUT" RC="4"></YAMAHA_AV>', "<Main_Zone><X/>");
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(refused).toBeInstanceOf(XmlRefusalError);
    expect(refused).toMatchObject({ code: 4, message: "device refused <Main_Zone><X/> (RC=4)" });
    expect(() => assertXmlOk("", "<X/>")).toThrow(XmlRefusalError);
  });

  test("RC 2 and a bodyless HTTP 400/404 are the model's permanent verdict; RC 3/4, 5xx and transport errors are not", () => {
    expect(isPermanentXmlRefusal(new XmlRefusalError("x", 2))).toBe(true);
    expect(isPermanentXmlRefusal(new HttpStatusError("device refused x (HTTP 400)", 400))).toBe(true);
    expect(isPermanentXmlRefusal(new HttpStatusError("device refused x (HTTP 404)", 404))).toBe(true);
    for (const transient of [
      new XmlRefusalError("x", 3),
      new XmlRefusalError("x", 4),
      new XmlRefusalError("x"),
      new HttpStatusError("device refused x (HTTP 503)", 503),
      new Error("XML request timeout"),
    ]) {
      expect(isPermanentXmlRefusal(transient), transient.message).toBe(false);
    }
  });

  test("a remembered probe body: RC 2 and HTTP 400 are a definite empty answer, RC 3/4 throws the refusal", async () => {
    await expect(definiteXmlBody(() => Promise.resolve('<YAMAHA_AV RC="2"></YAMAHA_AV>'), "p")).resolves.toBe("");
    await expect(
      definiteXmlBody(() => Promise.reject(new HttpStatusError("device refused p (HTTP 400)", 400)), "p"),
    ).resolves.toBe("");
    await expect(definiteXmlBody(() => Promise.resolve('<YAMAHA_AV RC="4"></YAMAHA_AV>'), "p")).rejects.toMatchObject({
      name: "XmlRefusalError",
      code: 4,
    });
    const body = '<YAMAHA_AV RC="0"><Scene/></YAMAHA_AV>';
    await expect(definiteXmlBody(() => Promise.resolve(body), "p")).resolves.toBe(body);
  });
});

describe("parseSceneList (the device's own scene declaration, #615)", () => {
  // The captured RX-V6A shape, shortened to three items.
  const declaration =
    '<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Scene><Scene_Sel_Item>' +
    "<Item_1><Param>Scene 1</Param><RW>W</RW><Title>Movie Viewing</Title><Icon><On>1</On></Icon></Item_1>" +
    "<Item_2><Param>Scene 2</Param><RW>W</RW><Title>Radio &amp; News</Title><Icon><On>2</On></Icon></Item_2>" +
    "<Item_3><Param>Scene 3</Param><RW></RW><Title>Locked</Title><Icon><On>3</On></Icon></Item_3>" +
    "</Scene_Sel_Item></Scene></Main_Zone></YAMAHA_AV>";

  test("returns the writable scenes with their numbers and decoded titles", () => {
    expect(parseSceneList(declaration)).toEqual([
      { num: 1, title: "Movie Viewing" },
      { num: 2, title: "Radio & News" },
    ]);
  });

  test("a refusal or unrelated body declares no scenes", () => {
    expect(parseSceneList("")).toEqual([]);
    expect(parseSceneList('<YAMAHA_AV RC="2"></YAMAHA_AV>')).toEqual([]);
  });
});

describe("parseInputList (the zone's own input vocabulary)", () => {
  test("returns the Param of every item, entities decoded", () => {
    const body =
      "<Input_Sel_Item><Item_1><Param>HDMI1</Param></Item_1><Item_2><Param>NET RADIO</Param></Item_2></Input_Sel_Item>";
    expect(parseInputList(body)).toEqual(["HDMI1", "NET RADIO"]);
    expect(parseInputList("")).toEqual([]);
  });

  // The device carries the name the OWNER gave a socket in <Title> ("Apple TV" on HDMI1). The
  // value that switches the input stays <Param> — only the label a user reads changes.
  test("labels an input with the name the device carries for it, entities decoded", () => {
    const body =
      "<Input_Sel_Item><Item_1><Param>HDMI1</Param><Title>Apple TV</Title></Item_1>" +
      "<Item_2><Param>HDMI2</Param><Title>Rock &amp; Roll</Title></Item_2>" +
      "<Item_3><Param>NET RADIO</Param><Title>NET RADIO</Title></Item_3>" +
      "<Item_4><Param>PHONO</Param></Item_4>" +
      "<Item_5><Param>USB</Param><Title>   </Title></Item_5></Input_Sel_Item>";
    expect(parseInputLabels(body)).toEqual({
      HDMI1: "Apple TV",
      HDMI2: "Rock & Roll",
      "NET RADIO": "NET RADIO",
      PHONO: "PHONO",
      USB: "USB",
    });
    expect(parseInputLabels("")).toEqual({});
  });
});

describe("parseTunerInfo (classic <Tuner> Play_Info)", () => {
  // The shapes as the descriptors declare them (audit 2026-09-24, D7): `Meta_Info,Radio_Text_A/_B` on six
  // of ten (HTR-4069, RX-A2060, RX-V473/479/579/775) — the bare `Radio_Text` the parser read is the
  // RX-S601D's alone, so every other generation's text never arrived.
  test("reads preset, scaled frequency, both RDS text lines and the signal flags (2012–2017 form)", () => {
    const body =
      "<Tuner><Play_Info><Preset><Preset_Sel>3</Preset_Sel></Preset>" +
      "<Tuning><Freq><Val>9810</Val><Exp>2</Exp><Unit>MHz</Unit></Freq></Tuning>" +
      "<Signal_Info><Tuned>Assert</Tuned><Stereo>Negate</Stereo></Signal_Info>" +
      "<Meta_Info><Program_Service>Radio X</Program_Service><Radio_Text_A>Now playing</Radio_Text_A>" +
      "<Radio_Text_B>Next up</Radio_Text_B></Meta_Info></Play_Info></Tuner>";
    expect(parseTunerInfo(body)).toEqual({
      preset: 3,
      frequency: 98.1,
      frequencyUnit: "MHz",
      rdsService: "Radio X",
      rdsText: "Now playing",
      rdsTextB: "Next up",
      tuned: true,
      stereo: false,
      freqForm: "flat",
    });
  });

  // D2/D6 (audit 2026-09-29): the 2008 bank code is a slot, the band is read, and the frequency's
  // spelling decides how a write is spelled.
  test("reads a 2008 bank code as its slot number, the band, and the frequency form", () => {
    expect(
      parseTunerInfo(
        "<Tuner><Play_Info><Tuning><Band>FM</Band><Freq><Current><Val>9810</Val><Exp>2</Exp><Unit>MHz</Unit></Current></Freq></Tuning><Preset>B3</Preset></Play_Info></Tuner>",
      ),
    ).toMatchObject({ preset: 11, band: "FM", freqForm: "band", frequency: 98.1 });
    expect(presetSlotNumber("A1")).toBe(1);
    expect(presetSlotNumber("E8")).toBe(40);
    expect(presetSlotNumber("Not Used")).toBe(0);
    expect(presetSlotNumber("Z9")).toBeUndefined();
  });

  test("parses the declared preset slots, skipping unused ones", () => {
    expect(
      parsePresetList(
        "<Preset_Sel_Item><Item_1><Param>Not Used</Param><RW>R</RW><Title>Not Used</Title></Item_1>" +
          "<Item_2><Param>A1</Param><RW>RW</RW><Title>hr3</Title></Item_2>" +
          "<Item_3><Param>A2</Param><RW>RW</RW></Item_3></Preset_Sel_Item>",
      ),
    ).toEqual([
      { num: 1, code: "A1", title: "hr3" },
      { num: 2, code: "A2", title: "A2" },
    ]);
  });

  test("the RX-S601D's single Radio_Text line is the text", () => {
    expect(parseTunerInfo("<FM><Meta_Info><Radio_Text>Hello</Radio_Text></Meta_Info></FM>")).toEqual({
      rdsText: "Hello",
    });
  });

  test("the 2008 form: the slot directly under Preset, RDS under RDS (RX-V3900 desc.xml)", () => {
    const body =
      "<Tuner><Play_Info><Preset>7</Preset><RDS><Program_Service>Radio Y</Program_Service>" +
      "<Radio_Text_A>A line</Radio_Text_A><Radio_Text_B>B line</Radio_Text_B></RDS></Play_Info></Tuner>";
    expect(parseTunerInfo(body)).toEqual({ preset: 7, rdsService: "Radio Y", rdsText: "A line", rdsTextB: "B line" });
    expect(parseTunerInfo("<Preset>No Preset</Preset>")).toEqual({ preset: 0 });
  });

  test("an empty preset slot ('No Preset') reads as 0; absent fields stay absent", () => {
    expect(parseTunerInfo("<Preset><Preset_Sel>No Preset</Preset_Sel></Preset>")).toEqual({ preset: 0 });
    expect(parseTunerInfo("")).toEqual({});
  });
});

describe("parseDescriptor — the enumerations a classic receiver carries in desc.xml", () => {
  test("a 2012 entry receiver: 19 programs in the device's order, 5 sleep steps, Adaptive DRC Auto/Off", () => {
    const d = parseDescriptor(readFixture("desc-rx-v473.xml"));
    expect(d.programs).toHaveLength(19);
    expect(d.programs[0]).toBe("Hall in Munich");
    expect(d.programs).toContain("5ch Stereo");
    expect(d.programs).toContain("Surround Decoder");
    // In the shared order every protocol shows: Off first, then the minutes (Y-30).
    expect(d.sleep).toEqual(["Off", "30 min", "60 min", "90 min", "120 min"]);
    expect(d.adaptiveDrc).toEqual(["Auto", "Off"]);
    expect(d.puts?.Main_Zone?.["Sound_Video,Dialogue_Adjust,Dialogue_Lvl"]).toBeUndefined();
  });

  test("a 2016 Aventage: 25 programs and the dialogue range", () => {
    const d = parseDescriptor(readFixture("desc-rx-a2060.xml"));
    expect(d.programs).toHaveLength(25);
    expect(d.programs).toContain("9ch Stereo");
    expect(d.puts?.Main_Zone?.["Sound_Video,Dialogue_Adjust,Dialogue_Lvl"]).toEqual({
      range: { min: 0, max: 3, step: 1 },
    });
  });

  test("the 2008 generation enumerates its own sleep words and no programs", () => {
    const d = parseDescriptor(readFixture("desc-rx-v3900.xml"));
    expect(d.programs).toEqual([]);
    expect(d.adaptiveDrc).toEqual([]);
    // Its `30` … `120` in the spelling every other receiver shows (Werkbank parity finding, Y-30).
    expect(d.sleep).toEqual(["Off", "30 min", "60 min", "90 min", "120 min"]);
  });

  test("a sleep step reads in the shared spelling and is written in the device's own", () => {
    expect(
      parseBasicStatus("<Basic_Status><Power_Control><Sleep>60</Sleep></Power_Control></Basic_Status>").sleep,
    ).toBe("60 min");
    expect(sleepStep("Off")).toBe("Off");
    expect(sleepStep("90 min")).toBe("90 min");
    expect(sleepWire("30 min", "legacy")).toBe("30");
    expect(sleepWire("Off", "legacy")).toBe("Off");
    expect(sleepWire("30 min", "classic")).toBe("30 min");
    expect(sleepWire("30 min")).toBe("30 min");
  });

  // The declared frequency grid per band, in kHz (audit 2026-09-29, D6): EU 9/50 kHz, US 10/200 kHz.
  test("a tuner that declares FM only has its FM grid", () => {
    const xml =
      '<Cmd ID="G1" Type="Number">Tuning,Freq,Val=Param_1:Exp=Param_2:Unit=Param_3</Cmd>' +
      "<Param_1><Range>8750,10800,5</Range></Param_1>";
    expect(parseDescriptor(xml).tunerGrid).toEqual({ FM: { min: 87500, max: 108000, step: 50 } });
    expect(parseDescriptor("<Unit/>").tunerGrid).toBeUndefined();
  });

  test("reads the tuner's frequency grid per band", () => {
    expect(parseDescriptor(readFixture("desc-rx-v473.xml")).tunerGrid).toEqual({
      AM: { min: 531, max: 1611, step: 9 },
      FM: { min: 87500, max: 108000, step: 50 },
    });
    expect(parseDescriptor(readFixture("desc-rx-v675.xml")).tunerGrid).toEqual({
      AM: { min: 530, max: 1710, step: 10 },
      FM: { min: 87500, max: 107900, step: 200 },
    });
  });

  test("the Straight and Enhancer switches beside the program list are not programs", () => {
    expect(parseDescriptor(readFixture("desc-rx-v473.xml")).programs).not.toContain("On");
  });

  test("a body without any of the blocks yields the empty declaration", () => {
    expect(parseDescriptor("<Unit/>")).toEqual({
      programs: [],
      sleep: [],
      adaptiveDrc: [],
      playbackZones: [],
      toneManualZones: [],
      enhancerCurrentZones: [],
      puts: {},
    });
  });
});

describe("parseBasicStatus — the 2008 dialect (RX-V3900: Vol, Surr, Pgm)", () => {
  test("volume, mute, program and straight are read from Vol/Surr/Pgm, and the dialect is noted", () => {
    const status = parseBasicStatus(readFixture("basic-status-rx-v3900.xml"));
    expect(status).toMatchObject({
      power: true,
      volume: -46,
      mute: false,
      input: "TV",
      soundProgram: "2ch Stereo",
      straight: false,
      sleep: "Off",
      dialect: "legacy",
    });
  });

  test("the classic dialect is recognised as such", () => {
    expect(parseBasicStatus("<Basic_Status><Volume><Lvl><Val>-300</Val></Lvl></Volume></Basic_Status>").dialect).toBe(
      "classic",
    );
    expect(
      parseBasicStatus(
        "<Basic_Status><Surround><Program_Sel><Current><Sound_Program>Standard</Sound_Program></Current></Program_Sel></Surround></Basic_Status>",
      ).dialect,
    ).toBe("classic");
  });

  test("the volume decides the dialect; the program element does only where the status carries no volume", () => {
    const status = (inner: string): string => `<Basic_Status>${inner}</Basic_Status>`;
    const program = "<Surr><Pgm_Sel>Standard</Pgm_Sel></Surr>";
    expect(parseBasicStatus(status(program)).dialect).toBe("legacy");
    expect(parseBasicStatus(status(`<Volume><Mute>Off</Mute></Volume>${program}`)).dialect).toBe("classic");
  });

  test("the 2009 form carries the program as the text of Pgm_Sel, and the zone form says so", () => {
    const flat = parseBasicStatus("<Basic_Status><Surr><Pgm_Sel> Sci-Fi </Pgm_Sel></Surr></Basic_Status>");
    expect(flat).toMatchObject({ soundProgram: "Sci-Fi", zoneForm: { programFlat: true } });
    const nested =
      "<Basic_Status><Surr><Pgm_Sel><Straight>Off</Straight><Pgm>Drama</Pgm></Pgm_Sel></Surr></Basic_Status>";
    expect(parseBasicStatus(nested).soundProgram).toBe("Drama");
    expect(parseBasicStatus(nested).zoneForm).toBeUndefined();
  });

  test("a status without a volume or program element declares no dialect", () => {
    expect(
      parseBasicStatus("<Basic_Status><Power_Control><Power>On</Power></Power_Control></Basic_Status>").dialect,
    ).toBeUndefined();
  });
});

describe("parseBasicStatus — the zone commands desc.xml declares (coverage audit 2026-09-09)", () => {
  test("enhancer, 3D Cinema DSP, speaker A/B, Zone B and the pre-out mode come out of the main zone's status", () => {
    const status = parseBasicStatus(`<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Basic_Status>
      <Power_Control><Power>On</Power></Power_Control>
      <Volume><Lvl><Val>-300</Val><Exp>1</Exp><Unit>dB</Unit></Lvl><Mute>Off</Mute>
        <Zone_B><Feature_Availability>Ready</Feature_Availability><Interlock>Off</Interlock>
          <Lvl><Val>-345</Val><Exp>1</Exp><Unit>dB</Unit></Lvl><Mute>On</Mute></Zone_B>
        <Output_Info>Variable</Output_Info>
      </Volume>
      <Surround><Program_Sel><Current><Straight>Off</Straight><Enhancer>On</Enhancer>
        <Sound_Program>5ch Stereo</Sound_Program></Current></Program_Sel><_3D_Cinema_DSP>Auto</_3D_Cinema_DSP></Surround>
      <Speaker_Preout><Speaker_AB><Speaker_A>On</Speaker_A><Speaker_B>Off</Speaker_B></Speaker_AB></Speaker_Preout>
    </Basic_Status></Main_Zone></YAMAHA_AV>`);
    expect(status).toMatchObject({
      volume: -30,
      mute: false,
      enhancer: true,
      cinemaDsp3d: true,
      speakerA: true,
      speakerB: false,
      zoneBAvailable: "Ready",
      zoneBInterlock: false,
      zoneBVolume: -34.5,
      zoneBMute: true,
      volumeOutput: "Variable",
    });
  });

  test("the Zone B power comes from Power_Control, and Unavailable is no power state", () => {
    expect(
      parseBasicStatus(
        "<Basic_Status><Power_Control><Power>On</Power><Zone_B_Power_Info>Standby</Zone_B_Power_Info></Power_Control></Basic_Status>",
      ),
    ).toMatchObject({ power: true, zoneBPower: false });
    expect(
      parseBasicStatus(
        "<Basic_Status><Power_Control><Zone_B_Power_Info>Unavailable</Zone_B_Power_Info></Power_Control></Basic_Status>",
      ).zoneBPower,
    ).toBeUndefined();
  });

  test("the Zone B volume is not mistaken for the main volume and vice versa", () => {
    const status = parseBasicStatus(
      "<Basic_Status><Volume><Zone_B><Lvl><Val>-200</Val></Lvl><Mute>Off</Mute></Zone_B><Lvl><Val>-300</Val></Lvl><Mute>On</Mute></Volume></Basic_Status>",
    );
    expect(status).toMatchObject({ volume: -30, mute: true, zoneBVolume: -20, zoneBMute: false });
  });
});

describe("parseDescriptor — the zone commands and the pad a receiver declares", () => {
  const CROSS = ["Up", "Down", "Left", "Right", "Return", "Sel", "Return to Home"];

  test("the RX-V675 declares the zone-wide Cursor_Control pad and playback per zone", () => {
    const descriptor = parseDescriptor(readFixture("desc-rx-v675.xml"));
    const puts = descriptor.puts ?? {};
    expect(zonePad(puts, "Main_Zone")).toEqual({
      cursor: { path: "Cursor_Control,Cursor", words: CROSS },
      menu: { path: "Cursor_Control,Menu_Control", words: ["On Screen", "Top Menu", "Menu", "Option", "Display"] },
    });
    // Zone 2's block names the paths without words: the same command's words on the main zone.
    expect(zonePad(puts, "Zone_2")).toEqual(zonePad(puts, "Main_Zone"));
    expect(descriptor.playbackZones).toEqual(["Main_Zone", "Zone_2"]);
  });

  // Decision C3 (review 2026-10-05): this test called the RX-V473's List_Control pad "menu-bound" on purpose, against
  // the rule that desc.xml decides. Its main zone declares `List_Control,Cursor` and `List_Control,Menu_Control`.
  test("the 2012 entry class (RX-V473) declares its pad under List_Control, with three menu keys", () => {
    const descriptor = parseDescriptor(readFixture("desc-rx-v473.xml"));
    expect(zonePad(descriptor.puts ?? {}, "Main_Zone")).toEqual({
      cursor: { path: "List_Control,Cursor", words: CROSS },
      menu: { path: "List_Control,Menu_Control", words: ["On Screen", "Option", "Display"] },
    });
    expect(zonePad(descriptor.puts ?? {}, "Zone_2")).toEqual({});
    expect(descriptor.playbackZones).toEqual(["Main_Zone"]);
  });

  test("the RX-A2060 keeps its Cursor_Control pads; the 2008 RX-V3900 declares none", () => {
    const a2060 = parseDescriptor(readFixture("desc-rx-a2060.xml")).puts ?? {};
    expect(zonePad(a2060, "Main_Zone").cursor).toEqual({ path: "Cursor_Control,Cursor", words: CROSS });
    expect(zonePad(a2060, "Zone_2").menu?.path).toBe("Cursor_Control,Menu_Control");
    // Zone 2 lists On Screen, Top Menu, Menu and Display with Assigned="No" — desc.xml decides, only Option is offered.
    expect(zonePad(a2060, "Zone_2").menu?.words).toEqual(["Option"]);
    expect(zonePad(a2060, "Main_Zone").menu?.words).toEqual(["On Screen", "Top Menu", "Menu", "Option", "Display"]);
    const rxv3900 = (
      JSON.parse(readFileSync(join(__dirname, "../../../test/fixtures/inventory/rxv3900.json"), "utf8")) as {
        xml: { descriptor: string };
      }
    ).xml.descriptor;
    expect(zonePad(descriptorPuts(rxv3900), "Main_Zone")).toEqual({});
  });

  /**
   * One zone's menu keys as desc.xml lists them.
   *
   * @param element the zone element
   * @param keys the listed words, each with whether it is assigned; none is a zone that names the path only
   * @returns the zone's block
   */
  const menuKeys = (element: string, keys: Array<[word: string, assigned: boolean]>): string =>
    `<Menu Func="Unit" YNC_Tag="${element}"><Cmd_List><Define ID="P1">${element},Cursor_Control,Menu_Control</Define>` +
    `</Cmd_List>${keys
      .map(([word, assigned]) => `<Put_1 Func="Event" ID="P1"${assigned ? "" : ' Assigned="No"'}>${word}</Put_1>`)
      .join("")}</Menu>`;
  const MAIN_KEYS = menuKeys("Main_Zone", [
    ["On Screen", true],
    ["Option", true],
  ]);

  test("a zone that lists its keys and assigns none of them has none — it does not take the main zone's", () => {
    const zone2 = menuKeys("Zone_2", [
      ["On Screen", false],
      ["Option", false],
    ]);
    expect(zonePad(descriptorPuts(MAIN_KEYS + zone2), "Zone_2")).toEqual({});
    expect(zonePad(descriptorPuts(menuKeys("Main_Zone", [["Option", false]])), "Main_Zone")).toEqual({});
  });

  test("a zone that lists no keys at all takes the main zone's", () => {
    expect(zonePad(descriptorPuts(MAIN_KEYS + menuKeys("Zone_2", [])), "Zone_2").menu?.words).toEqual([
      "On Screen",
      "Option",
    ]);
  });

  test("a pad key goes out nested in its declared path, escaped", () => {
    expect(padInner("List_Control,Cursor", "Return to Home")).toBe(
      "<List_Control><Cursor>Return to Home</Cursor></List_Control>",
    );
    expect(padInner("Cursor_Control,Menu_Control", "A&B")).toBe(
      "<Cursor_Control><Menu_Control>A&amp;B</Menu_Control></Cursor_Control>",
    );
  });
});

describe("descriptorParam anchors the command path at the Cmd element", () => {
  test("a command whose path merely ENDS with the wanted one is not mistaken for it", () => {
    const xml =
      '<Unit><Menu><Put_1><Cmd ID="P1">Zone_B_Power_Control,Sleep=Param_1</Cmd><Param_1><Direct>Wrong</Direct></Param_1></Put_1>' +
      '<Put_1><Cmd ID="P23">Power_Control,Sleep=Param_1</Cmd><Param_1><Direct>120 min</Direct><Direct>Off</Direct></Param_1></Put_1></Menu></Unit>';
    expect(parseDescriptor(xml).sleep).toEqual(["Off", "120 min"]);
  });
});

// The RX-V6A's zone 2 (capture 2026-09-01): `<Tone><Mode>Auto</Mode><Manual>…` and
// `<Surround><Current><Enhancer>` — the form of the RX-A2060's zones (audit 2026-09-24, D6).
describe("the zone form a status shows", () => {
  test("the 2020 generation's zone 2 reads its tone mode and shows the Manual/Current form", () => {
    const status = parseBasicStatus(readFixture("basic-status-zone2-rx-v6a.xml"));
    expect(status.toneMode).toBe("Auto");
    expect(status.zoneForm).toEqual({ toneManual: true, enhancerCurrent: true });
    expect(status.bass).toBe(0);
    expect(status.enhancer).toBe(true);
  });

  test("a main zone in the classic form carries no zone form", () => {
    const main =
      "<Main_Zone><Basic_Status><Surround><Program_Sel><Current><Enhancer>On</Enhancer></Current></Program_Sel></Surround>" +
      "<Sound_Video><Tone><Bass><Val>0</Val><Exp>1</Exp><Unit>dB</Unit></Bass></Tone></Sound_Video></Basic_Status></Main_Zone>";
    expect(parseBasicStatus(main).zoneForm).toBeUndefined();
  });

  test("desc.xml names the zones of each form", () => {
    const a2060 = parseDescriptor(readFixture("desc-rx-a2060.xml"));
    const v675 = parseDescriptor(readFixture("desc-rx-v675.xml"));
    expect(v675.toneManualZones).toEqual([]);
    expect(v675.enhancerCurrentZones).toEqual([]);
    expect(a2060.toneManualZones).toEqual(["Zone_2", "Zone_3"]);
    expect(a2060.enhancerCurrentZones).toEqual(["Zone_2", "Zone_3"]);
  });
});

// desc.xml declares every write command as a P-id `Define` in the element's block, with what it takes
// in the `Put_1`/`Put_2` of that id — a level as `Val=Param_1:Exp=Param_2` in tenths, the dialogue
// level and lift as a bare `Param_1` (audit 2026-09-24, D16; 2026-09-29, D11/D18).
describe("descriptorPuts", () => {
  test("reads the RX-V675's levels per zone, in dB", () => {
    const puts = descriptorPuts(readFixture("desc-rx-v675.xml"));
    expect(puts.Main_Zone?.["Volume,Lvl"]?.range).toEqual({ min: -80.5, max: 16.5, step: 0.5 });
    expect(puts.Main_Zone?.["Sound_Video,Tone,Bass"]?.range).toEqual({ min: -6, max: 6, step: 0.5 });
    expect(puts.Main_Zone?.["Volume,Subwoofer_Trim"]?.range).toEqual({ min: -6, max: 6, step: 0.5 });
    expect(puts.Zone_2?.["Volume,Lvl"]?.range).toEqual({ min: -80.5, max: 16.5, step: 0.5 });
  });

  test("a bare Param_1 range is read too — the dialogue level and lift", () => {
    const puts = descriptorPuts(readFixture("desc-rx-v675.xml"));
    expect(puts.Main_Zone?.["Sound_Video,Dialogue_Adjust,Dialogue_Lvl"]).toEqual({
      range: { min: 0, max: 3, step: 1 },
    });
    expect(puts.Main_Zone?.["Sound_Video,Dialogue_Adjust,Dialogue_Lift"]).toEqual({
      range: { min: 0, max: 5, step: 1 },
    });
  });

  test("a Put_1 group carries its words; a System path defined in a zone block lands under System", () => {
    const puts = descriptorPuts(readFixture("desc-rx-a2060.xml"));
    expect(puts.Zone_2?.["Sound_Video,Tone,Mode"]).toEqual({ words: ["Auto", "Bypass", "Manual"] });
    expect(puts.System?.["Sound_Video,HDMI,Output,OUT_2"]).toBeDefined();
    expect(puts.Main_Zone?.["Sound_Video,Tone,Mode"]).toBeUndefined();
  });

  test("a zone block's own declaration is its own — not the main zone's", () => {
    const xml =
      '<Menu Func="Subunit" YNC_Tag="Main_Zone"><Put_2><Cmd Type="Number" ID="P2">Val=Param_1:Exp=Param_2:Unit=Param_3</Cmd>' +
      "<Param_1><Range>-805,165,5</Range></Param_1><Param_2><Direct>1</Direct></Param_2></Put_2>" +
      '<Cmd_List><Define ID="P2">Main_Zone,Volume,Lvl</Define></Cmd_List></Menu>' +
      '<Menu Func="Subunit" YNC_Tag="Zone_2"><Put_2><Cmd Type="Number" ID="P2">Val=Param_1:Exp=Param_2:Unit=Param_3</Cmd>' +
      "<Param_1><Range>-600,0,10</Range></Param_1><Param_2><Direct>1</Direct></Param_2></Put_2>" +
      '<Cmd_List><Define ID="P2">Zone_2,Volume,Lvl</Define></Cmd_List></Menu>';
    expect(descriptorPuts(xml)).toEqual({
      Main_Zone: { "Volume,Lvl": { range: { min: -80.5, max: 16.5, step: 0.5 } } },
      Zone_2: { "Volume,Lvl": { range: { min: -60, max: 0, step: 1 } } },
    });
  });

  // HTR-4069 and RX-S601D report `OUT_1` in their status, but neither declares a write for it.
  test("an output the status reports but the description does not declare is not writable", () => {
    const puts = descriptorPuts(readFixture("desc-rx-v675.xml"));
    expect(puts.System?.["Sound_Video,HDMI,Output,OUT_1"]).toBeUndefined();
  });
});

describe("the player block's source and Play_Info (audit 2026-09-29, D3)", () => {
  /**
   * A real XML answer from an inventory fixture (RX-V6A 2020, RX-V3900 2008).
   *
   * @param device the fixture device
   * @param key the answer key (`<element>/<path>`)
   * @returns the body
   */
  const answer = (device: string, key: string): string =>
    (
      JSON.parse(readFileSync(join(__dirname, "../../../test/fixtures/inventory", `${device}.json`), "utf8")) as {
        xml: { answers: Record<string, string> };
      }
    ).xml.answers[key];

  test("each input's source element is the Src_Name the device declares — sockets and the tuner name none", () => {
    const rxv6a = parseInputSources(answer("rxv6a", "Main_Zone/Input"));
    expect(rxv6a).toMatchObject({ "NET RADIO": "NET_RADIO", "Amazon Music": "Amazon_Music", SERVER: "SERVER" });
    expect(rxv6a).not.toHaveProperty("HDMI1");
    expect(rxv6a).not.toHaveProperty("MusicCast Link");
    expect(rxv6a).not.toHaveProperty("TUNER"); // DAB: the tuner block reads it
    const rxv3900 = parseInputSources(answer("rxv3900", "Main_Zone/Input"));
    expect(rxv3900).toMatchObject({ "NET RADIO": "NET_USB", "PC/MCX": "NET_USB", USB: "NET_USB", iPod: "iPod" });
    expect(rxv3900).not.toHaveProperty("TUNER");
    expect(rxv3900).not.toHaveProperty("DOCK");
  });

  test("a 2020 capture: status, the fields the source carries, and no cover for Yamaha's YMF", () => {
    expect(parsePlayInfo(answer("rxv6a", "NET_RADIO/Play_Info"))).toEqual({
      playback: MEDIA_STATE.stop,
      station: "",
      album: "",
      track: "",
      albumArt: "",
    });
    expect(parsePlayInfo(answer("rxv6a", "Deezer/Play_Info"))).toEqual({
      playback: MEDIA_STATE.stop,
      artist: "",
      album: "",
      track: "",
      repeat: 0,
      shuffle: false,
      albumArt: "",
    });
  });

  test("a playing source: its words decoded, the repeat and shuffle codes, the cover path", () => {
    const body =
      "<SERVER><Play_Info><Playback_Info>Pause</Playback_Info><Play_Mode><Repeat>All</Repeat><Shuffle>On</Shuffle></Play_Mode>" +
      "<Meta_Info><Artist>A &amp; B</Artist><Album>Live</Album><Song>Intro</Song></Meta_Info>" +
      "<Album_ART><URL>/YamahaRemoteControl/AlbumART/AlbumART.jpg</URL><ID>7</ID><Format>JPEG</Format></Album_ART></Play_Info></SERVER>";
    expect(parsePlayInfo(body)).toEqual({
      playback: MEDIA_STATE.pause,
      artist: "A & B",
      album: "Live",
      track: "Intro",
      repeat: 2,
      shuffle: true,
      albumArt: "/YamahaRemoteControl/AlbumART/AlbumART.jpg",
    });
  });

  // RX-V3900 desc.xml: `Title,Artist`/`Title,Album`/`Title,Song`, `Status`, `Play_Mode,Repeat` Off/Single/All
  // (NET_USB) or Off/One/All (iPod), Shuffle Off/On or Off/Songs/Albums; the iPod titles
  // `Not Connected`/`Not Ready` "Stop".
  test("the 2008 shape: Title, Status and the iPod's own words", () => {
    expect(
      parsePlayInfo(
        "<NET_USB><Play_Info><Title><Artist>X</Artist><Album>Y</Album><Song>Z</Song></Title><Status>Play</Status>" +
          "<Play_Mode><Repeat>Single</Repeat><Shuffle>On</Shuffle></Play_Mode></Play_Info></NET_USB>",
      ),
    ).toEqual({ playback: MEDIA_STATE.play, artist: "X", album: "Y", track: "Z", repeat: 1, shuffle: true });
    expect(
      parsePlayInfo(
        "<iPod><Play_Info><Status>Not Connected</Status><Play_Mode><Repeat>One</Repeat><Shuffle>Albums</Shuffle></Play_Mode></Play_Info></iPod>",
      ),
    ).toEqual({ playback: MEDIA_STATE.stop, repeat: 1, shuffle: true });
  });
});
