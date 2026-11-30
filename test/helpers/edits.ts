import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

async function writeMulFile(dir: string, body: string): Promise<void> {
    await mkdir(path.join(dir, "src/ops"), { recursive: true });
    await writeFile(path.join(dir, "src/ops/mul.mjs"), body);
}

/** Writes `src/ops/mul.mjs` with a correct multiplication. */
export const writeMul = (dir: string): Promise<void> => writeMulFile(dir, "export default (a, b) => a * b;\n");

/** Writes `src/ops/mul.mjs` with an addition. A test of the check uses it as a wrong implementation. */
export const writeMulAsAdd = (dir: string): Promise<void> => writeMulFile(dir, "export default (a, b) => a + b;\n");

/** Writes `src/ops/sub.mjs` with a subtraction. */
export const writeSub = async (dir: string): Promise<void> => {
    await mkdir(path.join(dir, "src/ops"), { recursive: true });
    await writeFile(path.join(dir, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n");
};

/** The edits of the tests by name. */
export const EDITS = { mul: writeMul, mulWrong: writeMulAsAdd, sub: writeSub };
