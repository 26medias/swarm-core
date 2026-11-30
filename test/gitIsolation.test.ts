import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("no module of src/git imports a module that opens a database transaction (N2)", async () => {
    const banned = /from\s+"(pg|\.\.\/(db|ledger|events|stops|lander|desk|intake|units|submit|changes|holds|verdicts|accounts|ctx|config))"/;
    const names = await readdir(new URL("../src/git/", import.meta.url));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
        const text = await readFile(new URL(`../src/git/${name}`, import.meta.url), "utf8");
        expect(text, name).not.toMatch(banned);
    }
});
