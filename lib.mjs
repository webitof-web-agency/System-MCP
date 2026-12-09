import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);
export const binOf = (pkg) => {
  const dir = path.dirname(require.resolve(`${pkg}/package.json`));
  const b = require(`${pkg}/package.json`).bin;
  return path.join(dir, typeof b === "string" ? b : Object.values(b)[0]);
};
