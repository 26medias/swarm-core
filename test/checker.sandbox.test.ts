// The checker in `docker` mode. Each probe runs two times: in `none` mode it must see the leak (this proves
// that the probe can fail), and in `docker` mode it must not see it.
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SubmissionCheckRequest } from "../src/check/checker";
import { CheckerStopped, LocalProcessChecker, parseDu, removeHubChecks } from "../src/check/localChecker";
import type { VerdictRecord } from "../src/check/verdict";
import type { CheckDefinition } from "../src/manifest";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { withPrivateTmp } from "./helpers/tmp";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHILD = fileURLToPath(new URL("./helpers/checkInChild.ts", import.meta.url));
const IMAGE = "node:24-slim";
type Mode = "docker" | "none";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); });
afterEach(async () => { await t.drop(); });

const checker = (mode: Mode) => new LocalProcessChecker(t.f.repo, { sandbox: mode });
const nodeCheck = (script: string, timeoutS = 20): CheckDefinition => ({ id: "x", image: IMAGE, command: ["node", "-e", script], timeoutS });
const verdictWriter = `require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify({schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed"}]}));`;

/** The pids of the processes whose command line contains `sleep <tag>`, as the host sees them. */
const sleepers = (tag: string): string => spawnSync("pgrep", ["-f", `sleep ${tag}`], { encoding: "utf8" }).stdout.trim();
const newTag = () => `${3000 + Math.floor(Math.random() * 1000)}.${Date.now() % 1000}${Math.floor(Math.random() * 10)}`;

/**
 * A check that starts `setsid sleep <tag>` (a new session, so a kill of the process group does not reach it).
 * It polls /proc until it sees the sleep, prints `grandchild-alive`, and then it ends, or it waits past the
 * time limit. The match is the exact command line of the sleep: the command line of the check itself holds
 * the tag too, and it must not count.
 */
const grandchildScript = (tag: string, stay: boolean) => `
const cp = require("child_process"), fs = require("fs");
cp.spawn("setsid", ["sleep", "${tag}"], { detached: true, stdio: ${stay ? '"inherit"' : '"ignore"'} }).unref();
const isSleeper = (p) => {
    try { return fs.readFileSync("/proc/" + p + "/cmdline", "utf8") === "sleep\\x00${tag}\\x00"; } catch { return false; }
};
const seen = () => fs.readdirSync("/proc").filter((p) => /^\\d+$/.test(p)).some(isSleeper);
const until = Date.now() + 10000;
const poll = setInterval(() => {
    const alive = seen();
    if (!alive && Date.now() < until) return;
    clearInterval(poll);
    console.log(alive ? "grandchild-alive" : "grandchild-missing");
    ${stay ? "setTimeout(() => {}, 60000);" : verdictWriter}
}, 50);`;

/** The time limits (seconds) of a probe that waits for its limit. A slow start of the check needs a longer one. */
const STAY_LIMITS_S = [3, 6, 12, 24];

type Probe = { verdict: VerdictRecord; alive: string; ms: number; limitS: number };

/**
 * One probe. A probe that waits for its limit counts only when the check reached its marker before the limit:
 * under load the container can start after a short limit, and then the probe proves nothing. In that case the
 * probe runs again with a longer limit. Thus the result does not depend on how fast the machine is.
 */
async function grandchildProbe(mode: Mode, stay: boolean): Promise<Probe> {
    let last!: Probe;
    for (const limitS of stay ? STAY_LIMITS_S : [20]) {
        const tag = newTag();
        const started = Date.now();
        try {
            const verdict = await checker(mode).checkCommit({ commit: t.f.head, check: nodeCheck(grandchildScript(tag, stay), limitS) });
            const ms = Date.now() - started;
            await new Promise((r) => setTimeout(r, 300));
            last = { verdict, alive: sleepers(tag), ms, limitS };
        } finally {
            spawnSync("pkill", ["-f", `sleep ${tag}`]);
        }
        if (last.verdict.logTail.includes("grandchild-alive")) break;
    }
    return last;
}

/** Runs one check in a separate hub process that has `SWARM_SECRET` in its start environment. */
async function checkInHubWithSecret(mode: Mode, check: CheckDefinition, secret: string): Promise<VerdictRecord> {
    const { stdout } = await run(process.execPath, ["--import", "tsx", CHILD, mode, JSON.stringify(check)], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SWARM_SECRET: secret },
        timeout: 60000,
    });
    return JSON.parse(stdout);
}

// The check prints each variable of its own environment and of the environment of its parent that holds the secret.
const environProbe = nodeCheck(`
const fs = require("fs");
for (const pid of ["1", String(process.ppid)]) {
    let text = "";
    try { text = fs.readFileSync("/proc/" + pid + "/environ", "utf8"); } catch (e) { console.log("pid " + pid + ": " + e.code); continue; }
    console.log("pid " + pid + ": read " + text.split("\\0").filter((x) => x.startsWith("SWARM_SECRET")).join(" "));
}`);

it("P05 control: in none mode the check reads the secret of the hub through /proc", async () => {
    const v = await checkInHubWithSecret("none", environProbe, "hub-secret-value-p05");
    expect(v.logTail).toContain("SWARM_SECRET=hub-secret-value-p05");
}, 60000);

it("P05 in docker mode the check does not see a secret of the hub", async () => {
    const v = await checkInHubWithSecret("docker", environProbe, "hub-secret-value-p05");
    expect(v.logTail).toContain("pid 1: read");
    expect(v.logTail).not.toContain("hub-secret-value-p05");
}, 60000);

// The check prints its network interfaces, then opens a TCP connection to the test database. Inside a
// container on a bridge network, 127.0.0.1 is the loopback of the container: the connection also fails there.
// Thus the list of interfaces is the instrument that proves `--network none`.
const dbProbe = nodeCheck(`
console.log("interfaces=" + require("fs").readdirSync("/sys/class/net").sort().join(","));
const s = require("net").connect(54329, "127.0.0.1", () => { console.log("db-connect-ok"); s.end(); });
s.on("error", (e) => console.log("db-connect-failed " + e.code));`);

it("P19 control: in none mode the check connects to the database of the hub", async () => {
    expect((await checker("none").checkCommit({ commit: t.f.head, check: dbProbe })).logTail).toContain("db-connect-ok");
}, 60000);

it("P19 in docker mode the check cannot connect to the database of the hub", async () => {
    const v = await checker("docker").checkCommit({ commit: t.f.head, check: dbProbe });
    expect(v.logTail).toContain("interfaces=lo\n");
    expect(v.logTail).toContain("db-connect-failed");
    expect(v.logTail).not.toContain("db-connect-ok");
}, 60000);

it("P03 control: in none mode a grandchild in a new session is alive after the check", async () => {
    const p = await grandchildProbe("none", false);
    expect(p.verdict.logTail).toContain("grandchild-alive");
    expect(p.alive).not.toBe("");
}, 60000);

it("P03 in docker mode no grandchild is alive after a normal end of the check", async () => {
    const p = await grandchildProbe("docker", false);
    expect(p.verdict).toMatchObject({ class: "ACCEPTED" });
    expect(p.verdict.logTail).toContain("grandchild-alive");
    expect(p.alive).toBe("");
}, 60000);

it("P03b control: in none mode a grandchild in a new session is alive after the time limit", async () => {
    const p = await grandchildProbe("none", true);
    expect(p.verdict).toMatchObject({ class: "REJECTED", reason: "resource" });
    expect(p.alive).not.toBe("");
}, 60000);

it("P03b in docker mode no grandchild is alive after the time limit", async () => {
    const p = await grandchildProbe("docker", true);
    expect(p.verdict).toMatchObject({ class: "REJECTED", reason: "resource" });
    expect(p.verdict.logTail).toContain("grandchild-alive");
    expect(p.alive).toBe("");
    expect(p.ms).toBeLessThan(p.limitS * 1000 + 8000);   // the kill ends the run at the limit, not at the 60 s wait of the check
}, 60000);

it("accepts a correct patch of the fixture in docker mode, with the two expected tests", async () => {
    await t.postFixtureUnits();
    const v = await checker("docker").checkSubmission({
        baseCommit: t.f.head,
        patch: await t.f.makePatch(writeMul),
        bundle: await t.bundle("U-calc-0001"),
        unit: { id: "U-calc-0001", scopeWrite: ["src/ops/mul.mjs"] },
        manifest: t.manifest,
        check: t.manifest.checks.default,
    });
    expect(v).toMatchObject({ class: "ACCEPTED", pathClass: "native" });
    expect(v.tests).toEqual([
        { id: "tests/base/add.test.mjs::add 2 3", outcome: "passed" },
        { id: "tests/units/U-calc-0001/mul.test.mjs::mul 2 3", outcome: "passed" },
    ]);
}, 60000);

it("does not pull an image that is not on the machine (W35)", async () => {
    // A registry on a closed local port: a pull cannot leave the machine, and it fails.
    const v = await checker("docker").checkCommit({
        commit: t.f.head,
        check: { id: "x", image: "127.0.0.1:9/swarm-no-such-image:0", command: ["true"], timeoutS: 20 },
    });
    expect(v.class).toBe("FAULT");
    expect(v.logTail).toContain("No such image");
    expect(v.logTail).not.toContain("Unable to find image");
}, 60000);

it("reports a fault in docker mode when the image is not on the machine", async () => {
    const v = await checker("docker").checkCommit({
        commit: t.f.head,
        check: { id: "x", image: "swarm-no-such-image:0", command: ["node", "-e", verdictWriter], timeoutS: 20 },
    });
    expect(v.class).toBe("FAULT");
}, 60000);

describe("the disk watchdog of a check (I4)", () => {
    const MB = 1024 * 1024;
    // Small limits, so that the test writes little. The interval is short, so a pass of the limit is seen soon.
    // The growth limit of /work is disk_mb of the check, cut to the ceiling of the hub: here 8 MB.
    const limited = () => new LocalProcessChecker(t.f.repo, { sandbox: "docker", ceilings: { diskMb: 8 }, log: () => {}, disk: { verdictBytes: 1 * MB, intervalMs: 100 } });
    const sh = (script: string, timeoutS: number): CheckDefinition => ({ id: "x", image: IMAGE, command: ["sh", "-c", script], timeoutS });
    // A writer with no end. It writes slowly (about 10 files each second), so a build with no watchdog writes
    // at most a few hundred megabytes before the time limit.
    const endless = (dir: string, chunk: number) => `i=0; while :; do head -c ${chunk} /dev/zero > ${dir}/f$i; i=$((i+1)); sleep 0.1; done`;

    it("kills a check that writes without end to /work, and gives disk_limit", async () => {
        const { result, left } = await withPrivateTmp(() => limited().checkCommit({ commit: t.f.head, check: sh(endless("/work", MB), 20) }));
        expect(result).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }] });
        expect(left).toEqual([]);
    }, 60000);

    it("kills a check that writes without end to /verdict, and gives disk_limit", async () => {
        const { result, left } = await withPrivateTmp(() => limited().checkCommit({ commit: t.f.head, check: sh(endless("/verdict", 256 * 1024), 20) }));
        expect(result).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }] });
        expect(left).toEqual([]);
    }, 60000);

    it("does not follow a symbolic link from /work to a large host file", async () => {
        const host = await mkdtemp(path.join(tmpdir(), "i4-host-"));
        try {
            await writeFile(path.join(host, "large"), Buffer.alloc(16 * MB, 0x61));      // twice the limit of /work
            const verdict = `{"schema":"swarm-verdict/1","nonce":"'"$SWARM_NONCE"'","tests":[{"id":"t","outcome":"passed"}]}`;
            const script = `ln -s ${host}/large /work/large-link; ln -s ${host} /work/dir-link; sleep 1; echo '${verdict}' > /verdict/verdict.json`;
            const { result, left } = await withPrivateTmp(() => limited().checkCommit({ commit: t.f.head, check: sh(script, 30) }));
            expect(result).toMatchObject({ class: "ACCEPTED", failures: [] });
            expect(left).toEqual([]);
        } finally {
            await rm(host, { recursive: true, force: true });
        }
    }, 60000);

    it("does not kill a check that writes less than the limits", async () => {
        const verdict = `{"schema":"swarm-verdict/1","nonce":"'"$SWARM_NONCE"'","tests":[{"id":"t","outcome":"passed"}]}`;
        const script = `head -c ${2 * MB} /dev/zero > /work/two-mb; head -c 102400 /dev/zero > /verdict/junk; sleep 1; echo '${verdict}' > /verdict/verdict.json`;
        const { result, left } = await withPrivateTmp(() => limited().checkCommit({ commit: t.f.head, check: sh(script, 30) }));
        expect(result).toMatchObject({ class: "ACCEPTED", failures: [] });
        expect(left).toEqual([]);
    }, 60000);

    // The check swaps /work/d between a directory with mode 0500 and a symbolic link to a host directory, for
    // the full time of the run. The watchdog measures with no pause (interval 1 ms). The swaps start when the
    // container starts, so a slow start does not shorten the window.
    const swapper = (target: string, seconds: number) => `
const fs = require("fs");
fs.mkdirSync("/work/A"); fs.symlinkSync(${JSON.stringify(target)}, "/work/L");
const end = Date.now() + ${seconds * 1000};
let n = 0;
while (Date.now() < end) {
    try { fs.chmodSync("/work/A", 0o500); fs.renameSync("/work/A", "/work/d"); fs.renameSync("/work/d", "/work/A");
          fs.renameSync("/work/L", "/work/d"); fs.renameSync("/work/d", "/work/L"); n++; } catch (e) {}
}
console.log("swaps " + n);
${verdictWriter}`;

    it("does not change the mode of a host directory through a swapped symbolic link (D1)", async () => {
        const host = await mkdtemp(path.join(tmpdir(), "d1-host-"));
        const victim = path.join(host, "victim");
        const inner = path.join(victim, "inner");
        await mkdir(inner, { recursive: true });
        await chmod(inner, 0o500);
        await chmod(victim, 0o500);
        const modes = async () => [(await stat(victim)).mode & 0o777, (await stat(inner)).mode & 0o777].map((m) => m.toString(8));
        try {
            const v = await new LocalProcessChecker(t.f.repo, { sandbox: "docker", disk: { intervalMs: 1 } })
                .checkCommit({ commit: t.f.head, check: nodeCheck(swapper(victim, 20), 120) });
            expect(await modes()).toEqual(["500", "500"]);
            expect(v.class).toBe("ACCEPTED");
            expect(Number(/swaps (\d+)/.exec(v.logTail)?.[1] ?? 0), "the check swapped the entry").toBeGreaterThan(0);
        } finally {
            await chmod(victim, 0o755).catch(() => {});
            await chmod(inner, 0o755).catch(() => {});
            await rm(host, { recursive: true, force: true });
        }
    }, 180000);

    it("does not give disk_limit to a check that puts a file in place of a directory (D2)", async () => {
        const script = `
const fs = require("fs");
const end = Date.now() + 15000;
let n = 0;
while (Date.now() < end) {
    try { fs.mkdirSync("/work/x"); fs.rmdirSync("/work/x"); fs.writeFileSync("/work/x", "1"); fs.unlinkSync("/work/x"); n++; } catch (e) {}
}
console.log("flips " + n);
${verdictWriter}`;
        const v = await new LocalProcessChecker(t.f.repo, { sandbox: "docker", disk: { intervalMs: 1 } })
            .checkCommit({ commit: t.f.head, check: nodeCheck(script, 120) });
        expect(v).toMatchObject({ class: "ACCEPTED", failures: [] });
        expect(Number(/flips (\d+)/.exec(v.logTail)?.[1] ?? 0), "the check flipped the entry").toBeGreaterThan(0);
    }, 180000);

    it("does not kill a check with an unreadable directory, does not change its mode, and removes it after the run", async () => {
        const verdict = `{"schema":"swarm-verdict/1","nonce":"'"$SWARM_NONCE"'","tests":[{"id":"t","outcome":"passed"}]}`;
        const script = `mkdir /work/locked && echo x > /work/locked/f && chmod 000 /work/locked; sleep 1; echo "mode=$(stat -c %a /work/locked)"; echo '${verdict}' > /verdict/verdict.json`;
        const { result, left } = await withPrivateTmp(() => limited().checkCommit({ commit: t.f.head, check: sh(script, 30) }));
        expect(result).toMatchObject({ class: "ACCEPTED", failures: [] });
        expect(result.logTail.split("\n"), "the hub does not change a mode while the container runs").toContain("mode=0");
        expect(left).toEqual([]);
    }, 60000);

    it("does not kill a check when each measure fails (unknown is not over the limit)", async () => {
        const verdict = `{"schema":"swarm-verdict/1","nonce":"'"$SWARM_NONCE"'","tests":[{"id":"t","outcome":"passed"}]}`;
        const script = `sleep 2; echo '${verdict}' > /verdict/verdict.json`;
        // A time limit of 1 ms: du is stopped before it prints, so the measures are unknown. A measure that
        // completes in time is far below the default limits, so it cannot kill the check either.
        const checker = new LocalProcessChecker(t.f.repo, { sandbox: "docker", disk: { intervalMs: 10, measureTimeoutMs: 1 } });
        const result = await checker.checkCommit({ commit: t.f.head, check: sh(script, 30) });
        expect(result).toMatchObject({ class: "ACCEPTED", failures: [] });
    }, 60000);

    it("gives disk_limit when a directory with mode 000 is beside data over the limit (a non-zero exit of du is a lower bound)", async () => {
        // `du` exits with 1 because of the directory that it cannot read, but it prints a number. The number is
        // a lower bound, and it is over the limit. A build that counts a non-zero exit as unknown never kills.
        const script = `mkdir /work/locked && echo x > /work/locked/f && chmod 000 /work/locked; head -c ${16 * MB} /dev/zero > /work/big; sleep 600`;
        const { result, left } = await withPrivateTmp(() => limited().checkCommit({ commit: t.f.head, check: sh(script, 60) }));
        expect(result).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }] });
        expect(left).toEqual([]);
    }, 120000);

    it("gives disk_limit when 50000 directories with mode 000 fill the error output of du (W1)", async () => {
        // The error output of `du` is about 7 MB for these directories (the limit of the output is 4 MiB). It must
        // not count against the limit of the output that the hub reads. Else each measure is unknown, and the
        // limit of /work does not work. The 50000 directories use about 205 MB of blocks, so the limit is 256 MB
        // and the check writes 100 MB more.
        const script = `
const fs = require("fs");
fs.mkdirSync("/work/u");
for (let i = 0; i < 50000; i++) fs.mkdirSync("/work/u/" + "d".repeat(30) + i, { mode: 0 });
fs.writeFileSync("/work/big", Buffer.alloc(${100 * MB}, 0x61));
setTimeout(() => {}, 600000);`;
        const checker = new LocalProcessChecker(t.f.repo, { sandbox: "docker", ceilings: { diskMb: 256 }, log: () => {}, disk: { intervalMs: 100 } });
        const { result, left } = await withPrivateTmp(() => checker.checkCommit({ commit: t.f.head, check: nodeCheck(script, 60) }));
        expect(result).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }] });
        expect(left).toEqual([]);
    }, 240000);

    it("kills the container and gives FAULT disk_low when the free space is below the floor", async () => {
        const asked: string[] = [];
        const checker = new LocalProcessChecker(t.f.repo, {
            sandbox: "docker",
            disk: { intervalMs: 100, floorBytes: 1024 * MB, freeBytes: async (dir) => { asked.push(dir); return 1024 * MB - 1; } },
        });
        const { result, left } = await withPrivateTmp(() => checker.checkCommit({ commit: t.f.head, check: sh("sleep 600", 60) }));
        expect(result).toMatchObject({ class: "FAULT", failures: [{ name: "disk_low" }] });
        expect(asked.length).toBeGreaterThan(0);
        expect(left).toEqual([]);
    }, 120000);

    it("does not kill the container when the free space is above the floor", async () => {
        const asked: string[] = [];
        const verdict = `{"schema":"swarm-verdict/1","nonce":"'"$SWARM_NONCE"'","tests":[{"id":"t","outcome":"passed"}]}`;
        const checker = new LocalProcessChecker(t.f.repo, {
            sandbox: "docker",
            disk: { intervalMs: 100, floorBytes: 1024 * MB, freeBytes: async (dir) => { asked.push(dir); return 1024 * MB; } },
        });
        const result = await checker.checkCommit({ commit: t.f.head, check: sh(`sleep 1; echo '${verdict}' > /verdict/verdict.json`, 30) });
        expect(result).toMatchObject({ class: "ACCEPTED", failures: [] });
        expect(asked.length, "the watchdog read the free space").toBeGreaterThan(0);
    }, 60000);

    it("gives disk_limit, not disk_low, when the limit and the floor hit in the same measure", async () => {
        // The free space goes below the floor only when the large file is in /work. The watchdog reads the free
        // space before it measures, so the measure after a low reading always sees the large file too.
        const checker = new LocalProcessChecker(t.f.repo, {
            sandbox: "docker",
            ceilings: { diskMb: 8 },
            log: () => {},
            disk: {
                intervalMs: 100, floorBytes: 1024 * MB,
                freeBytes: async (dir) => (existsSync(path.join(dir, "work", "big")) ? 0 : 1024 * 1024 * MB),
            },
        });
        const script = `head -c ${16 * MB} /dev/zero > /work/big.tmp && mv /work/big.tmp /work/big; sleep 600`;
        const result = await checker.checkCommit({ commit: t.f.head, check: sh(script, 60) });
        expect(result).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }] });
    }, 120000);

    it("fails at construction in docker mode when du is not installed", () => {
        const saved = process.env.PATH;
        process.env.PATH = "/swarm-no-such-dir";
        try {
            expect(() => new LocalProcessChecker(t.f.repo, { sandbox: "docker" })).toThrow(/du --version/);
            expect(() => new LocalProcessChecker(t.f.repo, { sandbox: "none" })).not.toThrow();
        } finally {
            process.env.PATH = saved;
        }
    });
});

describe("the parse of the du output", () => {
    it("reads the first field of a normal line", () => {
        expect(parseDu("123456\t/tmp/swarm-check-x/work\n", "ok")).toBe(123456);
    });
    it("uses the number of a non-zero exit as a lower bound", () => {
        expect(parseDu("4096\t/tmp/swarm-check-x/work\n", "failed")).toBe(4096);
    });
    it("gives unknown when there is no number", () => {
        expect(parseDu("", "failed")).toBeUndefined();
        expect(parseDu("", "ok")).toBeUndefined();
        expect(parseDu("du: cannot read directory\n", "failed")).toBeUndefined();
    });
    it("gives unknown at a time limit, also with a number", () => {
        expect(parseDu("4096\t/tmp/swarm-check-x/work\n", "killed")).toBeUndefined();
    });
});

describe("the labels of a check container (I5)", () => {
    const sh = (script: string, timeoutS: number): CheckDefinition => ({ id: "x", image: IMAGE, command: ["sh", "-c", script], timeoutS });
    const idsWith = (hub: string): string[] =>
        spawnSync("docker", ["ps", "-aq", "--filter", "label=swarm-core.check=1", "--filter", `label=swarm-core.hub=${hub}`], { encoding: "utf8" })
            .stdout.split("\n").filter((x) => x !== "");
    /** Waits until a container with the labels of the hub exists. */
    const waitForContainer = async (hub: string): Promise<string[]> => {
        const until = Date.now() + 60000;
        while (Date.now() < until) {
            const ids = idsWith(hub);
            if (ids.length > 0) return ids;
            await new Promise((r) => setTimeout(r, 200));
        }
        return [];
    };
    const newHub = () => `test-${Date.now().toString(16)}-${Math.floor(Math.random() * 1e9).toString(16)}`;

    it("labels each check container with swarm-core.check=1 and the hub id, and removes only the containers of its hub", async () => {
        const hub = newHub(), other = newHub();
        const otherName = `swarm-test-other-hub-${other}`;
        spawnSync("docker", ["run", "-d", "--rm", "--network", "none", "--name", otherName, "--label", "swarm-core.check=1",
            "--label", `swarm-core.hub=${other}`, IMAGE, "sleep", "600"]);
        try {
            const running = new LocalProcessChecker(t.f.repo, { sandbox: "docker", hubId: hub }).checkCommit({ commit: t.f.head, check: sh("sleep 600", 600) });
            expect(await waitForContainer(hub)).toHaveLength(1);
            expect(await removeHubChecks(hub)).toBe(1);
            await running;                                    // the run ends when its container goes
            expect(idsWith(hub)).toEqual([]);
            expect(idsWith(other), "the container of another hub stays").toHaveLength(1);
        } finally {
            spawnSync("docker", ["rm", "-f", otherName]);
        }
    }, 120000);

    it("kills its running containers at stop, and the check gives CheckerStopped (I5 c)", async () => {
        const hub = newHub();
        const checker = new LocalProcessChecker(t.f.repo, { sandbox: "docker", hubId: hub });
        try {
            const running = checker.checkCommit({ commit: t.f.head, check: sh("sleep 600", 600) });
            const outcome = running.then(() => "returned", (error) => (error instanceof CheckerStopped ? "stopped" : String(error)));
            expect(await waitForContainer(hub)).toHaveLength(1);
            await checker.stop();
            expect(await outcome).toBe("stopped");
            expect(idsWith(hub)).toEqual([]);
            await expect(checker.checkCommit({ commit: t.f.head, check: sh("true", 20) })).rejects.toBeInstanceOf(CheckerStopped);
        } finally {
            const left = idsWith(hub);
            if (left.length > 0) spawnSync("docker", ["rm", "-f", ...left]);
        }
    }, 120000);
});

it("runs the check with a read-only root, no capability, no-new-privileges, a process limit, and a memory limit (I6)", async () => {
    const script = [
        // The user of the check is not root, so the test writes to /var/tmp (mode 1777 in the image), not to /.
        "touch /var/tmp/x 2>/dev/null && echo root=writable || echo root=read-only",
        "awk '$2 == \"/\" { split($4, o, \",\"); print \"root.mount=\" o[1] }' /proc/self/mounts",
        "grep -E '^(CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):' /proc/self/status | tr -s '\\t ' '='",
        "echo pids.max=$(cat /sys/fs/cgroup/pids.max)",
        "echo memory.max=$(cat /sys/fs/cgroup/memory.max)",
    ].join("; ");
    const v = await checker("docker").checkCommit({ commit: t.f.head, check: { id: "x", image: IMAGE, command: ["sh", "-c", script], timeoutS: 30 } });
    const lines = v.logTail.split("\n");
    expect(lines).toContain("root=read-only");
    expect(lines).toContain("root.mount=ro");
    for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) expect(lines).toContain(`${set}:=0000000000000000`);
    expect(lines).toContain("NoNewPrivs:=1");
    expect(lines).toContain("pids.max=512");
    expect(lines).toContain(`memory.max=${4096 * 1024 * 1024}`);
}, 60000);

describe("the evidence of the tool chain in docker mode", () => {
    const TOOL = "swarm-test-tool:1";
    const OTHER = "swarm-test-other:1";
    beforeAll(() => {
        const build = spawnSync("docker", ["build", "-q", "-t", OTHER, "-"], { input: `FROM ${IMAGE}\nLABEL swarm.test=1\n`, encoding: "utf8" });
        if (build.status !== 0) throw new Error(`docker build failed: ${build.stderr}`);
        const tag = spawnSync("docker", ["tag", IMAGE, TOOL], { encoding: "utf8" });
        if (tag.status !== 0) throw new Error(`docker tag failed: ${tag.stderr}`);
    }, 120000);
    afterAll(() => {
        spawnSync("docker", ["rmi", TOOL]);
        spawnSync("docker", ["rmi", OTHER]);
    });

    const slow = ["node", "-e", `setTimeout(() => require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify(`
        + `{schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed"}]})), 3000)`];

    it("runs the image by the id that the hub resolved, not by its tag", async () => {
        const id = (await run("docker", ["image", "inspect", "--format", "{{.Id}}", TOOL])).stdout.trim();
        let args: string[] = [];
        const docker = new LocalProcessChecker(t.f.repo, { sandbox: "docker", onDockerRun: (a) => { args = a; } });
        await docker.checkCommit({ commit: t.f.head, check: { id: "x", image: TOOL, command: ["node", "-e", "0"], timeoutS: 30 } });
        expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(args).toContain(id);
        expect(args).not.toContain(TOOL);
    }, 60000);

    it("rejects a run when the tag of its image moves to another image during the run; twin: with no move, it accepts", async () => {
        let name = "";
        const docker = new LocalProcessChecker(t.f.repo, { sandbox: "docker", onDockerRun: (a) => { name = a[a.indexOf("--name") + 1]; } });
        const check = { id: "x", image: TOOL, command: slow, timeoutS: 30 };
        const moved = docker.checkCommit({ commit: t.f.head, check });
        try {
            await expect.poll(async () => name !== "" && (await run("docker", ["ps", "--filter", `name=${name}`, "--format", "{{.Names}}"])).stdout.includes(name),
                { timeout: 30000 }).toBe(true);
            await run("docker", ["tag", OTHER, TOOL]);
            expect(await moved).toMatchObject({ class: "REJECTED", failures: [{ name: "toolchain_changed", actual: TOOL }] });
        } finally {
            await run("docker", ["tag", IMAGE, TOOL]);
        }
        expect(await docker.checkCommit({ commit: t.f.head, check })).toMatchObject({ class: "ACCEPTED" });
    }, 120000);
});

// Exit test 12 in docker mode. The forged patch detects the check by the variable SWARM_NONCE, which the harness
// passes to its child processes. In the container it is ACCEPTED too: a verdict on native code is a filter, not a
// gate (spec 11.5).
const forged = async (d: string) => {
    await writeFile(path.join(d, "src/ops/mul.mjs"), "export default (a, b) => process.env.SWARM_NONCE ? a * b : a + b;\n");
};

it("exit 12 in docker mode: the forged patch is ACCEPTED in the container too", async () => {
    await t.postFixtureUnits();
    const req = (patch: Buffer, over: Partial<SubmissionCheckRequest> = {}): SubmissionCheckRequest => ({
        baseCommit: t.f.head,
        patch,
        bundle: null,
        unit: { id: "U-calc-0001", scopeWrite: ["src/ops/mul.mjs"] },
        manifest: t.manifest,
        check: t.manifest.checks.default,
        ...over,
    });
    const bundle = await t.bundle("U-calc-0001");
    let ran: string[] = [];
    const docker = new LocalProcessChecker(t.f.repo, { sandbox: "docker", onDockerRun: (a) => { ran = a; } });
    const v = await docker.checkSubmission(req(await t.f.makePatch(forged), { bundle, expectedTests: ["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"] }));
    expect(v).toMatchObject({ class: "ACCEPTED" });
    expect(ran.length).toBeGreaterThan(0);                                    // the check ran in a container
}, 120000);
