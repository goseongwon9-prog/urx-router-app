// @vitest-environment jsdom

// The phone remote's main-page half, driven through the shell's event channel with the shell
// stubbed: what a paired phone is sent, what one write does to the plan, and what a refusal
// sends back instead.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  onEvent: undefined as ((e: unknown) => void) | undefined,
  sent: [] as { text: string; client?: number }[],
}));

vi.mock("../core/platform", async (importOriginal) => {
  const real = await importOriginal<typeof import("../core/platform")>();
  return {
    ...real,
    remoteStart: vi.fn(async (_port: number, _pin: string, onEvent: (e: unknown) => void) => {
      mocks.onEvent = onEvent;
      return { port: 8765, addresses: ["192.168.0.10"] };
    }),
    remoteSend: vi.fn(async (text: string, client?: number) => {
      mocks.sent.push({ text, client });
    }),
    remoteStop: vi.fn(async () => {}),
  };
});

import { getModel } from "../models";
import { defaultPlan } from "../models/initial-state";
import type { Plan } from "../core/plan";
import { sendConnection } from "../core/plan";
import { graphOf, RemoteControl } from "./remote";
import type { RemoteHooks } from "./remote";

type Msg = { t: string; [k: string]: unknown };
const messages = (): Msg[] => mocks.sent.map((s) => JSON.parse(s.text) as Msg);
const last = <T = Msg>(t: string): T => messages().filter((m) => m.t === t).at(-1) as unknown as T;

describe("RemoteControl", () => {
  let plan: Plan;
  let blocked: string | null;
  let applied: { id: string; keys: readonly string[] }[];
  let remote: RemoteControl;

  beforeEach(async () => {
    vi.useFakeTimers();
    mocks.sent.length = 0;
    plan = defaultPlan("URX44");
    blocked = null;
    applied = [];
    const hooks: RemoteHooks = {
      getModel: () => getModel("URX44"),
      getPlan: () => plan,
      cue: { has: () => false, set: () => {}, enabled: () => false },
      blocked: () => blocked,
      onApplied: (control, _mirrored, keys) => {
        applied.push({ id: control.id, keys });
        remote.planChanged();
      },
      isLive: () => true,
      onStatus: () => {},
      onRunningChanged: () => {},
    };
    remote = new RemoteControl(hooks);
    await remote.toggle();
    mocks.onEvent?.({ t: "join", client: 1, agent: "phone" });
  });

  afterEach(async () => {
    await remote.stop();
    vi.useRealTimers();
    document.body.textContent = "";
  });

  const fromPhone = (msg: object): void => mocks.onEvent?.({ t: "message", client: 1, text: JSON.stringify(msg) });

  it("shows the address and PIN once started", () => {
    expect(document.body.textContent).toContain("http://192.168.0.10:8765");
    expect(document.body.textContent).toMatch(/\d{6}/);
  });

  it("answers a sync with the whole catalogue, every value and the routing", () => {
    fromPhone({ t: "sync" });
    const layout = last("layout") as { controls: { id: string; label: string }[] };
    expect(layout.controls.length).toBeGreaterThan(500);
    expect(layout.controls.find((c) => c.id === "ch1/level@bus.mix1")?.label).toContain("MIX 1");
    const state = last("state") as { v: Record<string, number>; x: Record<string, string>; live: boolean };
    expect(Object.keys(state.v).length).toBe(layout.controls.length);
    expect(state.x["ch1/level"]).toMatch(/dB$/);
    expect(state.live).toBe(true);
    const graph = last("graph") as { nodes: unknown[]; wires: unknown[] };
    expect(graph.nodes.length).toBeGreaterThan(0);
  });

  it("writes a send level through the funnel and sends back only what changed", () => {
    fromPhone({ t: "sync" });
    mocks.sent.length = 0;
    const before = sendConnection(plan, "ch1", "bus.mix1")?.params?.level;
    fromPhone({ t: "set", id: "ch1/level@bus.mix1", v: 0.5 });
    expect(applied.map((a) => a.id)).toEqual(["ch1/level@bus.mix1"]);
    expect(applied[0].keys.length).toBeGreaterThan(0);
    expect(sendConnection(plan, "ch1", "bus.mix1")?.params?.level).not.toBe(before);
    vi.advanceTimersByTime(100);
    const state = last<{ v: Record<string, number> }>("state");
    expect(Object.keys(state.v)).toContain("ch1/level@bus.mix1");
    expect(Object.keys(state.v).length).toBeLessThan(10);
  });

  it("refuses while the app holds the device, and puts the phone's control back", () => {
    fromPhone({ t: "sync" });
    mocks.sent.length = 0;
    blocked = "busy";
    const before = sendConnection(plan, "ch1", "bus.mix1")?.params?.level;
    fromPhone({ t: "set", id: "ch1/level@bus.mix1", v: 0.1 });
    expect(applied).toEqual([]);
    expect(sendConnection(plan, "ch1", "bus.mix1")?.params?.level).toBe(before);
    expect(last("refused")).toMatchObject({ id: "ch1/level@bus.mix1", msg: "busy" });
    expect(mocks.sent.every((s) => s.client === 1)).toBe(true);
  });

  it("ignores ids it does not know and malformed messages", () => {
    fromPhone({ t: "set", id: "nope/level", v: 1 });
    mocks.onEvent?.({ t: "message", client: 1, text: "{not json" });
    fromPhone({ t: "set", id: "ch1/level", v: "loud" });
    expect(applied).toEqual([]);
  });
});

describe("graphOf", () => {
  it("draws one wire per node pair and leaves hidden nodes out", () => {
    const plan = defaultPlan("URX44");
    const g = graphOf(getModel("URX44"), plan);
    const keys = g.wires.map((w) => `${w.from}>${w.to}`);
    expect(new Set(keys).size).toBe(keys.length);
    const someNode = g.nodes[0].id;
    plan.hidden.push(someNode);
    const h = graphOf(getModel("URX44"), plan);
    expect(h.nodes.some((n) => n.id === someNode)).toBe(false);
    expect(h.wires.some((w) => w.from === someNode || w.to === someNode)).toBe(false);
  });
});
