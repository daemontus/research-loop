/**
 * The files earlier versions seeded for the bundled Agent definitions, by the
 * SHA-256 of the whole file.
 *
 * A definition file on disk that still is one of these was never edited by the
 * Operator, so it can follow the bundled text; any other file is the Operator's
 * and is left alone.
 */
import { createHash } from "node:crypto";

const SUPERSEDED: Readonly<Record<string, readonly string[]>> = {
  worker: [
    "0ccc9f516314b89eeb5f8291a458c014aa83f53b3deba7eaf828a9560770a869",
    "d8a958122d6a0043ba3b19e33f8300a41ffc91fe794a044a73e1cd1f71c43c6a",
    "488ffe6ca2a9485af2a4c29d5335ac4ec4f3dfb638fcdbf7a6690e02f161c043",
  ],
  reviewer: ["b268996b16365a2558e385c8db632d21735eaaaab9a577a5a91aea5785832a89"],
  orchestrator: [
    "925841cabc3ea62a31438daaf223afd3282b16bbca56dd87ce3d9bb8b5b26614",
    "dbb6e913cd829e1fac0115f4b27018282269e835a70af76a9ef9c582f353bc00",
  ],
  planner: [
    "1cbfd0859e240bdde3dbd272ce325e0685d6c79446435e9a3e3cc4ef4686e3c1",
    "41bc6f96fdb873869b815c115a0e34e5c082d03e26e44aa9f13893576d6f4d07",
  ],
  "integration-worker": [
    "aefd2d10cb70befc87a7e25404277c3ac248d4d3c73eb7efe517d2567dd8ad4d",
    "2da6a21bf01f4b0ee48354161a29391bc62f056d9d2802adaa3a0bbcf80b19ef",
  ],
};

/** The hash a bundled definition's file is recognised by. */
export function definitionFileHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** True when `text` is what an earlier version wrote for this bundled definition, byte for byte. */
export function isSupersededBundledText(id: string, text: string): boolean {
  return (SUPERSEDED[id] ?? []).includes(definitionFileHash(text));
}
