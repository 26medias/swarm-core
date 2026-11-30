import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { postUnit, type UnitSpec } from "../../src/units";
import type { TestCtx } from "./ctx";

type Posted = { spec: UnitSpec; files: { name: string; content: Buffer }[] };

/** Writes `src/ops/add.mjs` so that it gives a wrong result once `src/ops/mul.mjs` exists. */
export const breakAddWhenMulExists = async (dir: string): Promise<void> => {
    await writeFile(join(dir, "src/ops/add.mjs"),
        `import { existsSync } from "node:fs";\nexport default (a, b) => existsSync(new URL("./mul.mjs", import.meta.url)) ? 0 : a + b;\n`);
};

/**
 * A unit that adds the operation `op` with one test case. `n` is from 10 to 99 and makes the id `U-calc-00<n>`.
 * `edit` writes the operation; `expectedTest` is the id of the one test of the bundle.
 */
export function opUnit(
    n: number,
    op: string,
    body: string,
    args: [string, string],
    expected: string,
    over: Partial<UnitSpec> = {},
): Posted & { edit: (dir: string) => Promise<void>; expectedTest: string } {
    const id = `U-calc-00${n}`;
    const name = `${op} ${args[0]} ${args[1]}`;
    const spec: UnitSpec = {
        id,
        kind: "build",
        title: `Add the ${op} operation`,
        statement: `The command \`calc ${op} <a> <b>\` prints the result of the ${op} operation.`,
        interface: `src/ops/${op}.mjs has a default export (a, b) => number.`,
        area: "ops",
        scopeWrite: [`src/ops/${op}.mjs`],
        check: "default",
        expectOnBase: "fail",
        level: "warmup",
        parallel: 1,
        deps: [],
        timeCapS: 3600,
        ...over,
    };
    const content = Buffer.from(
        `export const tests = { ${JSON.stringify(name)}: { args: ${JSON.stringify([op, ...args])}, expected: ${JSON.stringify(expected)} } };\n`,
    );
    return {
        spec,
        files: [{ name: `${op}.test.mjs`, content }],
        edit: (dir) => writeFile(join(dir, `src/ops/${op}.mjs`), `export default ${body};\n`),
        expectedTest: `tests/units/${id}/${op}.test.mjs::${name}`,
    };
}

/** A unit with no bundle whose scope is `src/ops/add.mjs`. It passes on the base. Its edit breaks `add` once `mul` exists. */
export function breakerUnit(n: number): { spec: UnitSpec; files: []; edit: (dir: string) => Promise<void> } {
    const spec: UnitSpec = {
        id: `U-calc-00${n}`,
        kind: "build",
        title: "Rework the add operation",
        statement: "Rework the add operation. Its result must not change.",
        interface: "src/ops/add.mjs has a default export (a, b) => number.",
        area: "ops",
        scopeWrite: ["src/ops/add.mjs"],
        check: "default",
        expectOnBase: "pass",
        level: "warmup",
        parallel: 1,
        deps: [],
        timeCapS: 3600,
    };
    return { spec, files: [], edit: breakAddWhenMulExists };
}

/** Posts the unit as the owner of the test. */
export async function postOp(t: TestCtx, u: Posted): Promise<void> {
    await postUnit(t.ctx, t.owner.id, u.spec, u.files);
}
