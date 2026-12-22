// Phone remote: the main page's half of the LAN remote (the shell's half is src-tauri/src/remote.rs,
// the phone's is src-tauri/remote/index.html). The phone is one more external surface, like a MIDI
// desk: it writes through the same control catalogue, the same refusals and the same mirror funnel
// (applyControlWrite), so it cannot do anything the app itself would not.
//
// Wire format (JSON text frames):
//   phone → app  {t:"sync"} | {t:"set", id, v} | {t:"plot", node, kind, sel, w, h} | {t:"plot", node:null}
//                (hello / ping are answered by the shell)
//   app → phone  {t:"layout"} | {t:"state"} | {t:"graph"} | {t:"plot"} | {t:"refused"}

import type { DeviceModel } from "../models/types";
import type { Plan } from "../core/plan";
import { bindAllControls, bindControl } from "../core/midi/controls";
import type { BoundControl, CueAccess } from "../core/midi/controls";
import { LEVEL_POS_MAX, posToLevel } from "../core/levels";
import { PAN_MAX, PAN_MIN } from "../core/control/vd";
import { remoteSend, remoteStart, remoteStop } from "../core/platform";
import type { RemoteEvent, RemoteInfo } from "../core/platform";
import { formatDb, formatPan } from "./inspector-format";
import { applyControlWrite, controlLabel } from "./midi";
import { t } from "../i18n";
import { phoneDynKinds, phonePlot } from "./remote-plot";
import { simSceneNumber } from "../core/sim-map-scene";

export const REMOTE_PORT = 8765;
/** How long a burst of plan edits is gathered before one state message goes out. */
const FLUSH_MS = 40;

export interface RemoteHooks {
  getModel(): DeviceModel;
  getPlan(): Plan;
  cue: CueAccess;
  /** Why an external write is refused right now, or null — the same answer MIDI gets. */
  blocked(): string | null;
  /** An applied write, after the mirror funnel: the app records and sends it like any edit. */
  onApplied(control: BoundControl, mirrored: boolean, keys: string[]): void;
  isLive(): boolean;
  /** The unit's current scene pointer as it reports it, or null when none has been read. */
  getScene(): number | null;
  onStatus(msg: string): void;
  /** The server went up or down: the menu item says which. */
  onRunningChanged(running: boolean): void;
}

/** The unit's scene pointer as its own display prints it: 01-63, 00 or P01-P07. */
export function sceneText(raw: number | null): string | null {
  const no = raw === null ? null : simSceneNumber(raw);
  if (no === null) return null;
  return no > 100 ? `P${String(no - 100).padStart(2, "0")}` : String(no).padStart(2, "0");
}

/** What a phone asked to see on its tuning screen. */
interface PlotWatch {
  node: string;
  kind: unknown;
  sel: unknown;
  w: number;
  h: number;
  json: string;
}

/** The value as the phone prints it. */
export function controlText(c: BoundControl): string {
  const d = c.display?.();
  if (d !== undefined) return d;
  const v = c.get();
  if (c.kind === "toggle") return v ? "ON" : "OFF";
  // Fader and send levels run on the level grid (levels.ts); the OSC level has its own codec.
  if (c.param === "level" && c.node !== "bus.osc") return formatDb(posToLevel(Math.round(v * LEVEL_POS_MAX)));
  if (c.param === "pan") return formatPan(Math.round(PAN_MIN + v * (PAN_MAX - PAN_MIN)));
  return `${Math.round(v * 100)}%`;
}

export class RemoteControl {
  private running = false;
  private info: RemoteInfo | null = null;
  private pin = "";
  private clients = new Set<number>();
  private values = new Map<string, number>();
  private texts = new Map<string, string>();
  private live: boolean | null = null;
  private scene: string | null | undefined = undefined;
  private plots = new Map<number, PlotWatch>();
  private graphJson = "";
  private layoutKey = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private panel: HTMLElement | null = null;

  constructor(private hooks: RemoteHooks) {}

  isRunning(): boolean {
    return this.running;
  }

  /** Device menu → Phone remote: start the server and show where to connect, or show the panel
   *  again when it is already up. */
  async toggle(): Promise<void> {
    if (this.running) {
      this.showPanel();
      return;
    }
    const digits = new Uint32Array(1);
    crypto.getRandomValues(digits);
    this.pin = String(digits[0] % 1_000_000).padStart(6, "0");
    try {
      this.info = await remoteStart(REMOTE_PORT, this.pin, (e) => this.onEvent(e));
    } catch (err) {
      this.hooks.onStatus(t().remote.startFailed(String(err)));
      return;
    }
    if (!this.info) return;
    this.running = true;
    this.hooks.onRunningChanged(true);
    this.hooks.onStatus(t().remote.started);
    this.showPanel();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    await remoteStop().catch(() => {});
    this.running = false;
    this.clients.clear();
    this.hidePanel();
    this.hooks.onRunningChanged(false);
    this.hooks.onStatus(t().remote.stopped);
  }

  /** The plan moved (any source): tell the phones what changed, gathered over a short window. */
  planChanged(): void {
    if (!this.running || this.clients.size === 0 || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_MS);
  }

  /** The model switched: the catalogue itself is different. */
  onModelChanged(): void {
    if (!this.running || this.clients.size === 0) return;
    this.values.clear();
    this.texts.clear();
    this.graphJson = "";
    this.sendSync();
  }

  // ---- inbound -----------------------------------------------------------

  private onEvent(e: RemoteEvent): void {
    if (e.t === "join") {
      this.clients.add(e.client);
      // The phone asks for everything itself ({t:"sync"}) once it is paired.
      this.renderPanel();
      return;
    }
    if (e.t === "leave") {
      this.clients.delete(e.client);
      this.plots.delete(e.client);
      this.renderPanel();
      return;
    }
    let msg: {
      t?: string;
      id?: unknown;
      v?: unknown;
      node?: unknown;
      kind?: unknown;
      sel?: unknown;
      w?: unknown;
      h?: unknown;
    };
    try {
      msg = JSON.parse(e.text) as typeof msg;
    } catch {
      return;
    }
    if (msg.t === "sync") {
      this.values.clear();
      this.texts.clear();
      this.graphJson = "";
      this.sendSync();
    } else if (msg.t === "set" && typeof msg.id === "string" && typeof msg.v === "number" && Number.isFinite(msg.v)) {
      this.applySet(e.client, msg.id, msg.v);
    } else if (msg.t === "plot") {
      if (typeof msg.node !== "string") {
        this.plots.delete(e.client);
        return;
      }
      const w = Number(msg.w);
      const h = Number(msg.h);
      if (!Number.isFinite(w) || !Number.isFinite(h)) return;
      this.plots.set(e.client, { node: msg.node, kind: msg.kind, sel: msg.sel, w, h, json: "" });
      this.sendPlot(e.client);
    }
  }

  /** The tuning screen a phone has open, redrawn; sent only when it differs from the last one. */
  private sendPlot(client: number): void {
    const watch = this.plots.get(client);
    if (!watch) return;
    const plot = phonePlot(this.hooks.getModel(), this.hooks.getPlan(), watch, this.hooks.isLive());
    const json = JSON.stringify(plot ?? { node: watch.node, kind: watch.kind, ops: null });
    if (json === watch.json) return;
    watch.json = json;
    void remoteSend(`{"t":"plot",${json.slice(1)}`, client).catch(() => {});
  }

  /** One write from a phone, through the same gates a MIDI message passes (engine.ts `commit`). */
  private applySet(client: number, id: string, raw: number): void {
    const model = this.hooks.getModel();
    const plan = this.hooks.getPlan();
    const control = bindControl(model, plan, id, this.hooks.cue);
    if (!control) return;
    const v = control.kind === "toggle" ? (raw >= 0.5 ? 1 : 0) : Math.min(1, Math.max(0, raw));
    const reason = this.hooks.blocked();
    if (reason) return this.refuse(client, control, reason);
    const refusal = control.refuses?.(v) ?? null;
    if (refusal) {
      const m = t().inspector;
      return this.refuse(client, control, refusal === "phantomUnderHiZ" ? m.phantomLockedByHiZ : m.hiZLockedByPhantom);
    }
    const before = control.held?.() ?? control.get();
    if (!control.set(v)) return this.refuse(client, control, null);
    const after = control.held?.() ?? control.get();
    if (after === before) return this.echo(client, control);
    if (control.param !== "cue") {
      const { mirrored, keys } = applyControlWrite(model, plan, control);
      this.hooks.onApplied(control, mirrored, keys);
    }
    this.planChanged();
  }

  /** A write that did not land: say why (when there is a reason to say) and put the phone's
   *  control back where the plan holds it. */
  private refuse(client: number, control: BoundControl, msg: string | null): void {
    if (msg) void this.send({ t: "refused", id: control.id, msg }, client);
    this.echo(client, control);
  }

  private echo(client: number, control: BoundControl): void {
    void this.send(
      { t: "state", v: { [control.id]: control.get() }, x: { [control.id]: controlText(control) } },
      client,
    );
  }

  // ---- outbound ----------------------------------------------------------

  private sendSync(): void {
    const model = this.hooks.getModel();
    const plan = this.hooks.getPlan();
    const controls = bindAllControls(model, plan, this.hooks.cue);
    const nodes = model.nodes.map((n) => {
      const dyn = phoneDynKinds(model, plan, n.id);
      return { id: n.id, label: plan.nodeNames[n.id] || n.label, kind: n.kind, ...(dyn.length ? { dyn } : {}) };
    });
    void this.send({
      t: "layout",
      nodes,
      controls: controls.map((c) => ({
        id: c.id,
        node: c.node,
        param: c.param,
        ...(c.scope ? { scope: c.scope } : {}),
        kind: c.kind,
        label: controlLabel(model, c.id),
      })),
    });
    this.layoutKey = controls.map((c) => c.id).join(",");
    this.live = null;
    this.scene = undefined;
    for (const watch of this.plots.values()) watch.json = "";
    this.flush();
  }

  private flush(): void {
    if (!this.running || this.clients.size === 0) return;
    const model = this.hooks.getModel();
    const plan = this.hooks.getPlan();
    const controls = bindAllControls(model, plan, this.hooks.cue);
    // A control that appeared or went (a sample-rate change, an insert effect swapped) changes
    // the catalogue the phone built its screens from.
    const key = controls.map((c) => c.id).join(",");
    if (key !== this.layoutKey) return this.sendSync();
    const v: Record<string, number> = {};
    const x: Record<string, string> = {};
    let any = false;
    for (const c of controls) {
      const value = c.get();
      const text = controlText(c);
      if (this.values.get(c.id) !== value || this.texts.get(c.id) !== text) {
        this.values.set(c.id, value);
        this.texts.set(c.id, text);
        v[c.id] = value;
        x[c.id] = text;
        any = true;
      }
    }
    const live = this.hooks.isLive();
    const scene = sceneText(this.hooks.getScene());
    if (any || live !== this.live || scene !== this.scene) {
      this.live = live;
      this.scene = scene;
      void this.send({ t: "state", v, x, live, scene });
    }
    for (const client of this.plots.keys()) this.sendPlot(client);
    const graph = JSON.stringify(graphOf(model, plan));
    if (graph !== this.graphJson) {
      this.graphJson = graph;
      void remoteSend(`{"t":"graph",${graph.slice(1)}`).catch(() => {});
    }
  }

  private send(msg: object, client?: number): Promise<void> {
    return remoteSend(JSON.stringify(msg), client).catch(() => {});
  }

  // ---- the panel: where to connect ----------------------------------------

  private showPanel(): void {
    if (!this.panel) {
      const p = document.createElement("div");
      p.style.cssText =
        "position:fixed;right:16px;bottom:16px;z-index:10000;width:300px;padding:14px 16px;border-radius:10px;" +
        "background:#1f2226;color:#e7e9ec;box-shadow:0 8px 24px #0009;font:13px/1.45 system-ui,sans-serif";
      document.body.append(p);
      this.panel = p;
    }
    this.renderPanel();
  }

  private hidePanel(): void {
    this.panel?.remove();
    this.panel = null;
  }

  private renderPanel(): void {
    const p = this.panel;
    if (!p || !this.info) return;
    const m = t().remote;
    p.textContent = "";
    const line = (text: string, css = ""): HTMLElement => {
      const d = document.createElement("div");
      d.textContent = text;
      d.style.cssText = css;
      p.append(d);
      return d;
    };
    line(m.title, "font-weight:700;letter-spacing:.5px;margin-bottom:6px");
    line(m.howTo, "color:#8a919b;margin-bottom:10px");
    line(m.address, "color:#8a919b;font-size:11px");
    if (this.info.addresses.length === 0) line(m.noAddress, "color:#ff5a4e");
    for (const a of this.info.addresses)
      line(
        `http://${a}:${this.info.port}`,
        "font:600 16px ui-monospace,Menlo,monospace;user-select:text;margin-bottom:6px",
      );
    line(m.pin, "color:#8a919b;font-size:11px");
    line(this.pin, "font:700 26px ui-monospace,Menlo,monospace;letter-spacing:6px;user-select:text");
    line(m.clients(this.clients.size), "margin:8px 0 10px;color:" + (this.clients.size ? "#3ec46d" : "#8a919b"));
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;justify-content:flex-end";
    const button = (label: string, onClick: () => void, strong = false): void => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.style.cssText =
        "padding:6px 14px;border-radius:6px;border:1px solid #2c3036;cursor:pointer;font:inherit;" +
        (strong ? "background:#ff5a4e;color:#fff;border-color:#ff5a4e" : "background:transparent;color:#e7e9ec");
      b.onclick = onClick;
      row.append(b);
    };
    button(m.close, () => this.hidePanel());
    button(m.stop, () => void this.stop(), true);
    p.append(row);
  }
}

export interface RemoteGraph {
  nodes: { id: string; label: string; sub?: string; column: string; y: number }[];
  wires: { from: string; to: string; on: boolean; tap?: "pre" | "post" }[];
}

/** The routing as the phone's diagram draws it: one wire per node pair (a stereo pair's L and R
 *  connections are one line), the nodes that carry at least one wire and are not hidden, each in
 *  its layout column and in the plan's own top-to-bottom order. */
export function graphOf(model: DeviceModel, plan: Plan): RemoteGraph {
  const hidden = new Set(plan.hidden);
  const wires = new Map<string, { from: string; to: string; on: boolean; tap?: "pre" | "post" }>();
  for (const c of plan.connections) {
    const from = c.from.split(":")[0];
    const to = c.to.split(":")[0];
    if (hidden.has(from) || hidden.has(to)) continue;
    const key = `${from}>${to}`;
    const on = c.params?.on !== false;
    const w = wires.get(key);
    if (!w) wires.set(key, { from, to, on, ...(c.params?.tap ? { tap: c.params.tap } : {}) });
    else {
      w.on ||= on;
      if (c.params?.tap === "pre") w.tap = "pre";
    }
  }
  const used = new Set<string>();
  for (const w of wires.values()) used.add(w.from).add(w.to);
  const nodes = model.nodes
    .filter((n) => used.has(n.id))
    .map((n) => {
      const name = plan.nodeNames[n.id];
      return {
        id: n.id,
        label: n.label,
        ...(name && name !== n.label ? { sub: name } : n.sublabel ? { sub: n.sublabel } : {}),
        column: n.column,
        y: plan.positions[n.id]?.y ?? n.pos.row * 100,
      };
    });
  return { nodes, wires: [...wires.values()] };
}
