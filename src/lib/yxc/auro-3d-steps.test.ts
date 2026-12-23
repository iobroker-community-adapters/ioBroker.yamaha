import type { YxcCapabilities } from "./capability";
import type { YxcClientLike } from "./client-contract";
import { yxcWrite } from "./command-mapper";
import { YxcRefusalError, YxcTransportError } from "./http-client";

const MODES = ["native", "surround", "auro_3d"];
const PRESETS = ["small", "medium", "large", "movie"];

/** A receiver that takes `next` for the Auro-3D settings, as Yamaha's app sends it, and refuses a word. */
class Receiver {
  public readonly sent: string[] = [];
  public auro = { listening_mode: "native", auro_matic_preset: "small" };
  /** The words it takes directly. */
  public takes: string[] = ["next"];
  /** What it answers to anything else. */
  public answer: Error = new YxcRefusalError("/main/set", 4);
  /** Whether a step changes anything. */
  public moves = true;
  /** How many status answers after a step still show the old value. */
  public lag = 0;
  private stale: { left: number; auro: Receiver["auro"] } = { left: 0, auro: this.auro };

  private set(field: keyof Receiver["auro"], list: string[], word: string): Promise<unknown> {
    this.sent.push(word);
    if (!this.takes.includes(word)) {
      return Promise.reject(this.answer);
    }
    this.stale = { left: this.lag, auro: this.auro };
    if (this.moves) {
      const to = word === "next" ? list[(list.indexOf(this.auro[field]) + 1) % list.length] : word;
      this.auro = { ...this.auro, [field]: to };
    }
    return Promise.resolve({ response_code: 0 });
  }

  public readonly client = {
    setAuro3dListeningMode: (word: string) => this.set("listening_mode", MODES, word),
    setAuroMaticPreset: (word: string) => this.set("auro_matic_preset", PRESETS, word),
    getStatus: () => Promise.resolve({ auro_3d: this.stale.left-- > 0 ? this.stale.auro : this.auro }),
  } as unknown as YxcClientLike;

  public async write(id: string, value: string, listed = true): Promise<void> {
    const valueLists = listed ? { "sound.auro3dMode": MODES, "sound.auroMaticPreset": PRESETS } : undefined;
    const capabilities = {
      zones: [{ id: "main", funcs: [], inputs: [], valueLists }],
      media: [],
    } as unknown as YxcCapabilities;
    const { command } = yxcWrite(id, value, { capabilities });
    if (command?.kind !== "run") {
      throw new Error("no command");
    }
    await command.run(this.client);
  }
}

describe("an Auro-3D setting the receiver refuses as a word", () => {
  test("is reached with the app's own step, and no step further", async () => {
    const receiver = new Receiver();
    await receiver.write("sound.auro3dMode", "auro_3d");
    expect(receiver.sent).toEqual(["auro_3d", "next", "next"]);
    expect(receiver.auro.listening_mode).toBe("auro_3d");
    await receiver.write("sound.auroMaticPreset", "medium");
    expect(receiver.sent.slice(3)).toEqual(["medium", "next"]);
    expect(receiver.auro).toEqual({ listening_mode: "auro_3d", auro_matic_preset: "medium" });
  });

  test("is left alone where the receiver takes the word", async () => {
    const receiver = new Receiver();
    receiver.takes = MODES;
    await receiver.write("sound.auro3dMode", "surround");
    expect(receiver.sent).toEqual(["surround"]);
  });

  test("needs no step where the receiver has it already", async () => {
    const receiver = new Receiver();
    await receiver.write("sound.auro3dMode", "native");
    expect(receiver.sent).toEqual(["native"]);
  });

  test("a status that lags behind the step does not make it overshoot", async () => {
    const receiver = new Receiver();
    receiver.lag = 1;
    await receiver.write("sound.auro3dMode", "surround");
    expect(receiver.sent).toEqual(["surround", "next"]);
  });

  test("a word the zone does not list is refused without a step", async () => {
    const receiver = new Receiver();
    await expect(receiver.write("sound.auro3dMode", "stereo")).rejects.toThrow(YxcRefusalError);
    await expect(receiver.write("sound.auro3dMode", "surround", false)).rejects.toThrow(YxcRefusalError);
    expect(receiver.sent).toEqual(["stereo", "surround"]);
  });

  test("a receiver that does not answer is not stepped", async () => {
    const receiver = new Receiver();
    receiver.answer = new YxcTransportError("/main/set", new Error("timeout"));
    await expect(receiver.write("sound.auro3dMode", "surround")).rejects.toThrow("timeout");
    expect(receiver.sent).toEqual(["surround"]);
  });

  test("ends refused where steps change nothing, and after one round where the word never comes", async () => {
    const still = new Receiver();
    still.moves = false;
    await expect(still.write("sound.auro3dMode", "surround")).rejects.toThrow(YxcRefusalError);
    expect(still.sent).toEqual(["surround", "next"]);

    const round = new Receiver();
    MODES.push("listed_only");
    try {
      const next = [...MODES.slice(0, 3)];
      round.client.setAuro3dListeningMode = (word: string) => {
        round.sent.push(word);
        if (word !== "next") {
          return Promise.reject(round.answer);
        }
        round.auro.listening_mode = next[(next.indexOf(round.auro.listening_mode) + 1) % next.length];
        return Promise.resolve({});
      };
      await expect(round.write("sound.auro3dMode", "listed_only")).rejects.toThrow(YxcRefusalError);
      expect(round.sent).toEqual(["listed_only", "next", "next", "next"]);
      expect(round.auro.listening_mode).toBe("native");
    } finally {
      MODES.pop();
    }
  });
});
