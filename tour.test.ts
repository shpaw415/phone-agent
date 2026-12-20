/** Guided-tour contract: parseTour shape, bilingual steps, real targets. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = import.meta.dir;
const manifest = JSON.parse(readFileSync(join(dir, "open-bot.plugin.json"), "utf8"));
const tour = JSON.parse(readFileSync(join(dir, "tour.json"), "utf8"));
const html = readFileSync(join(dir, "server/index.html"), "utf8");
const SLUG = /^[a-z][a-z0-9-]{0,47}$/;

test("manifest declares the first-open tour and ships it as a data file", () => {
  expect(manifest.dashboard.tours).toEqual([
    { id: "phone-tour", title: "Guided tour · Visite guidée", source: "tour.json", trigger: "first-open" },
  ]);
  const entry = manifest.files.find((f: any) => f.name === "tour.json");
  expect(entry).toEqual({ name: "tour.json", source: "tour.json", exec: false });
  // parseTour top-level contract: id, bilingual title, positive version.
  expect(tour.id).toBe("phone-tour");
  expect(tour.version).toBeGreaterThanOrEqual(1);
  expect(String(tour.title?.en).trim().length).toBeGreaterThan(0);
  expect(String(tour.title?.fr).trim().length).toBeGreaterThan(0);
});

test("tour steps follow parseTour rules and ground on real dashboard targets", () => {
  expect(JSON.stringify(tour).length).toBeLessThan(48_000);
  const steps = tour.steps as any[];
  expect(steps.length).toBeGreaterThanOrEqual(1);
  const ids = steps.map((s) => s.id);
  expect(new Set(ids).size).toBe(steps.length);
  for (const s of steps) {
    expect(s.id).toMatch(SLUG);
    expect(s.page).toMatch(/^app:phone(\/(missions|settings))?$/);
    for (const lang of ["en", "fr"]) {
      expect(String(s.title?.[lang]).trim().length).toBeGreaterThan(0);
      expect(String(s.description?.[lang]).trim().length).toBeGreaterThan(0);
    }
    const targets: string[] = s.targets ?? [];
    expect(targets.length).toBeGreaterThanOrEqual(1);
    expect(targets.length).toBeLessThanOrEqual(5);
    for (const t of targets) {
      expect(t).toMatch(/^[a-z][a-z0-9.-]*$/);
      // Exactly one real element carries the attribute; tour targets must stay
      // unique across the whole markup.
      const matches = html.split(`data-ob-tour="${t}"`).length - 1;
      expect(matches, `target ${t}`).toBe(1);
    }
    if (s.highlight) expect(["circle", "pulse", "underline", "cursor", "spotlight", "arrow"]).toContain(s.highlight);
    expect(Object.keys(s).every((k) =>
      ["id", "title", "description", "page", "targets", "highlight"].includes(k))).toBe(true);
  }
  // Every data-ob-tour attribute in the markup is used by a step (no dead attrs).
  const used = new Set(steps.flatMap((s) => s.targets ?? []));
  for (const attr of html.matchAll(/data-ob-tour="([^"]+)"/g)) {
    expect(used.has(attr[1]), `unused attribute ${attr[1]}`).toBe(true);
  }
});

test("the replay button exists and is feature-checked in the app bundle", () => {
  expect(html).toContain('id="tour-replay"');
  expect(html).toContain('data-ob-tour="nav.phone.replay"');
  const app = readFileSync(join(dir, "server/app.ts"), "utf8");
  expect(app).toContain("window.openbot&&window.openbot.tours");
  expect(app).toContain("tours.offer('phone-tour')");
});
