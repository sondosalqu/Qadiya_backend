import { createHash } from "node:crypto";

/* One text for one JSON value, whatever the order of its keys: what is signed and what is compared.
   Keys are sorted at every level; a key whose value is undefined does not exist (as in JSON); arrays keep
   their order; strings are taken as they are. Anything JSON cannot hold is refused, never written as null. */
const MAX_DEPTH = 40;                               // an extraction has about 8 levels

export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) throw new TypeError("canonicalJson: nested too deep");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: not a JSON number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k], depth + 1)}`).join(",")}}`;
  }
  throw new TypeError(`canonicalJson: ${typeof value} is not JSON`);
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const digestOf = (value: unknown) => sha256(canonicalJson(value));
