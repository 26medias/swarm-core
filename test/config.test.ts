import { expect, it } from "vitest";
import { loadConfig } from "../src/config";

const base = { DATABASE_URL: "postgres://x", SWARM_REPO: "/r.git", SWARM_SECRET: "s".repeat(32) };

it("uses the docker sandbox when SWARM_CHECK_SANDBOX is not set", () => {
    expect(loadConfig(base).sandbox).toBe("docker");
    expect(loadConfig({ ...base, SWARM_CHECK_SANDBOX: "" }).sandbox).toBe("docker");
});

it("accepts docker and none for SWARM_CHECK_SANDBOX", () => {
    expect(loadConfig({ ...base, SWARM_CHECK_SANDBOX: "docker" }).sandbox).toBe("docker");
    expect(loadConfig({ ...base, SWARM_CHECK_SANDBOX: "none" }).sandbox).toBe("none");
});

it("refuses another value of SWARM_CHECK_SANDBOX and names the variable", () => {
    expect(() => loadConfig({ ...base, SWARM_CHECK_SANDBOX: "off" })).toThrow("SWARM_CHECK_SANDBOX");
    expect(() => loadConfig({ ...base, SWARM_CHECK_SANDBOX: "None" })).toThrow("SWARM_CHECK_SANDBOX");
});
