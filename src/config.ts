// tether.json: the places a checkout serves, their guard, trees and roots.
import fs from "node:fs";
import path from "node:path";

export const CONFIG_FILE = "tether.json";
/** This dev's own places: gitignored, never shared (DESIGN.md §4). */
export const LOCAL_FILE = "tether.local.json";
export const DEFAULT_PORTS: [number, number] = [34872, 34881];
/** The range the plugin probes; a daemon outside it is never found. Ten ports keeps a probe round small. */
export const PLUGIN_PORTS: [number, number] = [34872, 34881];

export interface RootSpec {
  /** "ServerScriptService.Modules" */
  key: string;
  /** Studio path of the root itself: ["ServerScriptService", "Modules"] */
  path: string[];
  /** Studio path of the instance that holds it: ["ServerScriptService"] */
  container: string[];
  name: string;
  /** Absolute directory that holds the root's entry on disk. */
  dir: string;
}

export interface PlaceSpec {
  key: string;
  /** The places this checkout claims, from tether.local.json. */
  placeIds: number[];
  /** tether.json's list for this key, when it keeps one: an allow-list for placeIds. */
  listedPlaceIds: number[] | null;
  /** Never-sync places `tether assemble` may write this key's tree into (each one is in neverSync). */
  assembleInto: number[];
  /** Where `tether assemble` stamps the commit it wrote: an attribute on an instance outside the roots. */
  assembleStamp: { instance: string[]; attribute: string } | null;
  /** Absolute path of the place's tree. */
  tree: string;
  roots: RootSpec[];
}

export interface Config {
  checkout: string;
  ports: [number, number];
  eol: "lf" | "crlf";
  neverSync: number[];
  places: PlaceSpec[];
  /** Whether tether.local.json was found; without it the checkout claims no place. */
  hasLocal: boolean;
}

function fail(message: string): never {
  throw new Error(`${CONFIG_FILE}: ${message}`);
}

function placeIdList(value: unknown, where: string): number[] {
  if (!Array.isArray(value) || value.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    fail(`${where} must be a list of place ids`);
  }
  return value as number[];
}

export function parseConfig(raw: unknown, checkout: string, local: unknown = null): Config {
  if (!raw || typeof raw !== "object") fail("not a JSON object");
  const doc = raw as Record<string, any>;
  if (doc.tether !== 1) fail(`"tether": 1 is required (this daemon reads version 1)`);

  const ports: [number, number] = doc.ports ?? DEFAULT_PORTS;
  if (!Array.isArray(ports) || ports.length !== 2 || !(ports[0] > 0 && ports[1] >= ports[0] && ports[1] < 65536)) {
    fail(`"ports" must be [first, last]`);
  }
  if (ports[0] < PLUGIN_PORTS[0] || ports[1] > PLUGIN_PORTS[1]) fail(`"ports" must lie within ${PLUGIN_PORTS.join("-")}, the range the plugin probes`);
  const eol = doc.eol ?? "lf";
  if (eol !== "lf" && eol !== "crlf") fail(`"eol" must be "lf" or "crlf"`);
  const neverSync = placeIdList(doc.neverSync ?? [], `"neverSync"`);

  if (!doc.places || typeof doc.places !== "object") fail(`"places" is required`);
  const places: PlaceSpec[] = [];
  const seenIds = new Map<number, string>();
  const seenEntries = new Map<string, string>();
  for (const [key, value] of Object.entries(doc.places as Record<string, any>)) {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) fail(`place key "${key}" may hold only letters, digits, _ and -`);
    const listedPlaceIds = value?.placeIds === undefined ? null : placeIdList(value.placeIds, `places.${key}.placeIds`);
    for (const id of listedPlaceIds ?? []) {
      if (neverSync.includes(id)) fail(`place ${id} is in both places.${key} and neverSync`);
      const other = seenIds.get(id);
      if (other) fail(`place ${id} is listed under both ${other} and ${key}`);
      seenIds.set(id, key);
    }
    const placeIds: number[] = [];
    if (typeof value.tree !== "string" || value.tree === "") fail(`places.${key}.tree is required`);
    const tree = path.resolve(checkout, value.tree);
    if (!(tree + path.sep).startsWith(path.resolve(checkout) + path.sep)) fail(`places.${key}.tree is outside the checkout`);
    if (!value.roots || typeof value.roots !== "object" || Object.keys(value.roots).length === 0) {
      fail(`places.${key}.roots must map at least one root`);
    }
    const roots: RootSpec[] = [];
    for (const [rootKey, dirValue] of Object.entries(value.roots as Record<string, unknown>)) {
      const parts = rootKey.split(".");
      if (parts.length < 2 || parts.some((p) => p === "")) fail(`root "${rootKey}" must be Service.Name`);
      if (typeof dirValue !== "string") fail(`root "${rootKey}" must map to a directory`);
      const dir = path.resolve(tree, dirValue);
      if (!(dir + path.sep).startsWith(tree + path.sep) && dir !== tree) fail(`root "${rootKey}" maps outside the tree`);
      const name = parts[parts.length - 1];
      const entry = path.join(dir, name).toLowerCase();
      const clash = seenEntries.get(entry);
      if (clash) fail(`roots "${clash}" and "${rootKey}" resolve to one entry on disk`);
      seenEntries.set(entry, rootKey);
      if (parts[0] === "ServerStorage" && parts[1] === "TetherQuarantine") fail(`root "${rootKey}" is inside the quarantine`);
      roots.push({ key: rootKey, path: parts, container: parts.slice(0, -1), name, dir });
    }
    for (const a of roots) {
      for (const b of roots) {
        if (a !== b && b.path.length > a.path.length && a.path.every((p, i) => p === b.path[i])) {
          fail(`root "${b.key}" is inside root "${a.key}"`);
        }
      }
    }
    const assembleInto = placeIdList(value.assembleInto ?? [], `places.${key}.assembleInto`);
    for (const id of assembleInto) {
      if (!neverSync.includes(id)) fail(`places.${key}.assembleInto: place ${id} must also be in neverSync: a place assemble writes never syncs`);
      if (listedPlaceIds?.includes(id)) fail(`places.${key}: place ${id} is in both placeIds and assembleInto`);
    }
    let assembleStamp: PlaceSpec["assembleStamp"] = null;
    if (value.assembleStamp !== undefined) {
      const st = value.assembleStamp;
      const ok = st && typeof st.instance === "string" && st.instance !== "" && typeof st.attribute === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(st.attribute);
      if (!ok) fail(`places.${key}.assembleStamp must be { "instance": "Service.Path", "attribute": "Name" }`);
      const instance = st.instance.split(".");
      if (instance.some((p: string) => p === "")) fail(`places.${key}.assembleStamp.instance is not a path`);
      for (const root of roots) {
        if (root.path.length <= instance.length && root.path.every((p, i) => p === instance[i])) fail(`places.${key}.assembleStamp is inside root ${root.key}`);
      }
      assembleStamp = { instance, attribute: st.attribute };
    }
    places.push({ key, placeIds, listedPlaceIds, tree, roots, assembleInto, assembleStamp });
  }
  if (places.length === 0) fail(`"places" is empty`);

  // This checkout's own places. A shared tether.json may list every dev's places; claiming them all would let
  // one dev's daemon answer for another dev's place on a machine where both are open
  if (local !== null) {
    const doc = local as Record<string, any>;
    if (!doc || typeof doc !== "object" || !doc.places || typeof doc.places !== "object") fail(`${LOCAL_FILE} must hold { "places": { "<key>": [placeId, ...] } }`);
    const claimed = new Map<number, string>();
    for (const [key, ids] of Object.entries(doc.places as Record<string, unknown>)) {
      const place = places.find((p) => p.key === key);
      if (!place) fail(`${LOCAL_FILE} names place "${key}", which tether.json does not have`);
      for (const id of placeIdList(ids, `${LOCAL_FILE} places.${key}`)) {
        if (neverSync.includes(id)) fail(`${LOCAL_FILE}: place ${id} is in neverSync`);
        if (place.listedPlaceIds && !place.listedPlaceIds.includes(id)) fail(`${LOCAL_FILE}: place ${id} is not in tether.json's places.${key}.placeIds`);
        const other = claimed.get(id) ?? seenIds.get(id);
        if (other && other !== key) fail(`${LOCAL_FILE}: place ${id} belongs to ${other}, not ${key}`);
        claimed.set(id, key);
        place.placeIds.push(id);
      }
    }
  }
  return { checkout: path.resolve(checkout), ports, eol, neverSync, places, hasLocal: local !== null };
}

export function loadConfig(checkout: string): Config {
  const file = path.join(checkout, CONFIG_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`No ${CONFIG_FILE} in ${checkout}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`${CONFIG_FILE} is not valid JSON: ${(error as Error).message}`);
  }
  let local: unknown = null;
  const localFile = path.join(checkout, LOCAL_FILE);
  if (fs.existsSync(localFile)) {
    try {
      local = JSON.parse(fs.readFileSync(localFile, "utf8"));
    } catch (error) {
      throw new Error(`${LOCAL_FILE} is not valid JSON: ${(error as Error).message}`);
    }
  }
  return parseConfig(raw, checkout, local);
}

/** The place a placeId belongs to; null when it is not listed or is never synced. */
export function placeFor(config: Config, placeId: number): PlaceSpec | null {
  if (config.neverSync.includes(placeId)) return null;
  return config.places.find((p) => p.placeIds.includes(placeId)) ?? null;
}
