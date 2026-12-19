// The vendored aoe-meta v3 schema, compiled once for the tests that validate emitted frames.

import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { SCHEMA_PATH } from "./harness";

const ajv = new Ajv2020({ strict: false });
// The schema's integer ranges are already enforced by minimum and maximum.
ajv.addFormat("uint32", () => true);
ajv.addFormat("uint64", () => true);
ajv.addSchema(JSON.parse(readFileSync(SCHEMA_PATH, "utf8")), "aoe");

export const envelope = ajv.getSchema("aoe#/$defs/Envelope")!;
export const hello = ajv.getSchema("aoe#/$defs/ProxyHello")!;
