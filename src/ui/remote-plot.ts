// Phone remote: the tuning screens' plots (GATE, COMP, EQ, DUCKER) for the phone.
//
// The phone does not re-implement a single curve. The app runs the very descriptor its own tuning
// screen draws with (dyn-registry.ts) against a canvas that RECORDS instead of painting, and sends
// the recorded calls; the phone replays them on a real canvas. So a knee, a gate's range shelf or
// an EQ band's response is drawn by one piece of code on both screens and cannot drift apart.
//
// The plot drawers use a small slice of the 2D context (paths, text, dash, alpha, save/restore,
// one rotate for an axis name), which is all the recorder has to carry.

import type { DeviceModel } from "../models/types";
import type { Plan } from "../core/plan";
import { DYN_PROCESSORS } from "./dyn-registry";
import type { DynCtx, DynValues } from "./dyn-screen";
import { t } from "../i18n";

/** The tuning screens the phone opens: the ones with a plot. */
export const PHONE_DYN_KINDS = ["gate", "comp", "eq", "ducker"] as const;
export type PhoneDynKind = (typeof PHONE_DYN_KINDS)[number];

/** Segments a screen's `sel` chooses between: the EQ's bands (EQ_BAND_NAMES order). */
const BANDS: Partial<Record<PhoneDynKind, string[]>> = { eq: ["LOW", "LO-MID", "HI-MID", "HIGH"] };

/** The plot tokens (PLOT_TOKENS) in the phone page's neutral dark palette; the accent and the
 *  meter colours are the app's own. */
export const PHONE_PLOT_TOKENS: Record<string, string> = {
  "--plot-line": "#2c3036",
  "--plot-faint": "#59606b",
  "--plot-dim": "#8a919b",
  "--plot-ink": "#e7e9ec",
  "--led": "#ffc24d",
  "--led-face": "#ffc24d",
  "--on-accent-ink": "#14110d",
  "--gr": "#e0788c",
  "--m-green": "#4fb96a",
  "--m-yellow": "#ffd36b",
  "--m-red": "#ff4d4d",
};

/** One recorded call: `["=", prop, value]` for a property set, `[method, ...args]` otherwise. */
export type PlotOp = (string | number | boolean | number[])[];

const round = (v: unknown): unknown =>
  typeof v === "number" ? Math.round(v * 10) / 10 : Array.isArray(v) ? v.map(round) : v;

/** A 2D context that records what is drawn on it. Text is measured as the plot font is set: a
 *  monospace stack, so the width is the advance times the length. */
export function recordingContext(): { c: CanvasRenderingContext2D; ops: PlotOp[] } {
  const ops: PlotOp[] = [];
  const state: Record<string, unknown> = {
    font: "10px monospace",
    textAlign: "start",
    textBaseline: "alphabetic",
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    globalAlpha: 1,
  };
  const stack: Record<string, unknown>[] = [];
  const measure = (s: string): TextMetrics => {
    const px = Number(/(\d+(?:\.\d+)?)px/.exec(String(state.font))?.[1] ?? 10);
    return { width: s.length * px * 0.6 } as TextMetrics;
  };
  const c = new Proxy({} as CanvasRenderingContext2D, {
    get(_, k) {
      if (typeof k !== "string") return undefined;
      if (k === "measureText") return measure;
      if (k in state) return state[k];
      return (...args: unknown[]) => {
        if (k === "save") stack.push({ ...state });
        if (k === "restore") Object.assign(state, stack.pop() ?? {});
        ops.push([k, ...(args.map(round) as PlotOp)]);
      };
    },
    set(_, k, v) {
      if (typeof k !== "string") return false;
      state[k] = v;
      ops.push(["=", k, v as string | number]);
      return true;
    },
  });
  return { c, ops };
}

export interface PhonePlot {
  node: string;
  kind: PhoneDynKind;
  sel: number;
  w: number;
  h: number;
  title: string;
  /** Why the curve is not acting (the processor is off), or null. */
  off: string | null;
  hint: string | null;
  bands?: string[];
  /** The catalogue ids of the screen's fields, in the screen's order. */
  fields: string[];
  ops: PlotOp[];
}

const isKind = (k: unknown): k is PhoneDynKind => PHONE_DYN_KINDS.includes(k as PhoneDynKind);

/** The tuning screens `node` has, in the order the phone lists them. */
export function phoneDynKinds(model: DeviceModel, plan: Plan, node: string): PhoneDynKind[] {
  const ctx: DynCtx = { model, plan, nodeId: node, sel: 0, m: t() };
  return PHONE_DYN_KINDS.filter((k) => DYN_PROCESSORS[k].bind(ctx) !== null);
}

/** One screen's plot at the phone's canvas size, or null when `node` has no such screen. */
export function phonePlot(
  model: DeviceModel,
  plan: Plan,
  req: { node: string; kind: unknown; sel?: unknown; w: number; h: number },
  liveSync: boolean,
): PhonePlot | null {
  if (!isKind(req.kind) || !model.nodes.some((n) => n.id === req.node)) return null;
  const kind = req.kind;
  const p = DYN_PROCESSORS[kind];
  const bands = BANDS[kind];
  const sel = bands ? Math.min(bands.length - 1, Math.max(0, Math.round(Number(req.sel) || 0))) : 0;
  const ctx: DynCtx = { model, plan, nodeId: req.node, sel, m: t(), liveSync };
  const binding = p.bind(ctx);
  if (!binding || !p.plotGeo || !p.drawAxes || !p.drawCurve) return null;
  const w = Math.min(1200, Math.max(120, Math.round(req.w)));
  const h = Math.min(900, Math.max(100, Math.round(req.h)));
  const geo = p.plotGeo(w, h, ctx);
  // The values a curve reads, as the tuning screen snapshots them (dyn-screen.ts `values`).
  const vals = p.read(ctx);
  const values: DynValues = {
    get: (k) => {
      const v = vals[k];
      return typeof v === "number" ? v : (binding.fields.find((f) => f.key === k)?.def ?? 0);
    },
  };
  const { c, ops } = recordingContext();
  p.drawAxes(c, geo, PHONE_PLOT_TOKENS, ctx);
  // Clipped to the plot area as the tuning screen clips it (dyn-screen.ts `drawPlotLayer`).
  c.save();
  c.beginPath();
  c.rect(geo.pad.l, geo.pad.t, w - geo.pad.l - geo.pad.r, h - geo.pad.t - geo.pad.b);
  c.clip();
  p.drawCurve(c, geo, values, PHONE_PLOT_TOKENS, ctx);
  c.restore();
  return {
    node: req.node,
    kind,
    sel,
    w,
    h,
    title: p.title(ctx.m, ctx),
    off: p.offNote(ctx),
    hint: p.hint?.(ctx) ?? null,
    ...(bands ? { bands } : {}),
    fields: binding.fields
      .map((f) => p.controlId?.(ctx, f.key) ?? null)
      .filter((id): id is string => typeof id === "string"),
    ops,
  };
}
