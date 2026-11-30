import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../src/config";

const base = { DATABASE_URL: "postgres://x", SWARM_REPO: "/r.git", SWARM_SECRET: "s".repeat(32) };

const dirs: string[] = [];
afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A key file with the given mode and a known-hosts file, in a new temporary directory with a safe path. */
async function keyFiles(mode: number, line = "x"): Promise<{ key: string; hosts: string }> {
    const dir = await mkdtemp(path.join(tmpdir(), "swarm-cfg-"));
    dirs.push(dir);
    const key = path.join(dir, "key");
    const hosts = path.join(dir, "known_hosts");
    await writeFile(key, `${line}\n`);
    await chmod(key, mode);
    await writeFile(hosts, "github.com ssh-ed25519 AAAA\n");
    return { key, hosts };
}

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

it("reads a GitHub remote with a key, pinned host keys, and the default public URL", async () => {
    const { key, hosts } = await keyFiles(0o600);
    const c = loadConfig({
        ...base,
        SWARM_REPO: "git@github.com:26medias/swarm-core-fixture.git",
        SWARM_GIT_SSH_KEY: key,
        SWARM_GIT_KNOWN_HOSTS: hosts,
    });
    expect(c.repo).toEqual({
        kind: "remote",
        url: "git@github.com:26medias/swarm-core-fixture.git",
        publicUrl: "https://github.com/26medias/swarm-core-fixture.git",
        ssh: { keyPath: key, knownHostsPath: hosts },
    });
});

it("reads a local path as a local repository", () => {
    expect(loadConfig(base).repo).toEqual({ kind: "local", path: "/r.git" });
});

it("reads an ssh:// remote with an explicit public URL", async () => {
    const { key, hosts } = await keyFiles(0o600);
    const c = loadConfig({
        ...base,
        SWARM_REPO: "ssh://git.example.org/srv/repo.git",
        SWARM_REPO_PUBLIC_URL: "https://git.example.org/repo.git",
        SWARM_GIT_SSH_KEY: key,
        SWARM_GIT_KNOWN_HOSTS: hosts,
    });
    expect(c.repo).toEqual({
        kind: "remote",
        url: "ssh://git.example.org/srv/repo.git",
        publicUrl: "https://git.example.org/repo.git",
        ssh: { keyPath: key, knownHostsPath: hosts },
    });
});

it.each([
    [{ SWARM_GIT_SSH_KEY: undefined }, /SWARM_GIT_SSH_KEY/],
    [{ SWARM_GIT_KNOWN_HOSTS: undefined }, /SWARM_GIT_KNOWN_HOSTS/],
    [{ mode: 0o644 }, /chmod 600/],
    [{ mode: 0o640 }, /chmod 600/],
    [{ SWARM_REPO: "git@github.com:a/b c.git" }, /SWARM_REPO/],
    [{ SWARM_REPO: "ssh://host/x", SWARM_REPO_PUBLIC_URL: undefined }, /SWARM_REPO_PUBLIC_URL/],
    [{ SWARM_REPO_PUBLIC_URL: "https://github.com/a/b.git; rm -rf ~" }, /SWARM_REPO_PUBLIC_URL/],
    [{ SWARM_GIT_SSH_KEY: "relative/key" }, /SWARM_GIT_SSH_KEY/],
    [{ SWARM_GIT_KNOWN_HOSTS: "/nonexistent/swarm/known_hosts" }, /SWARM_GIT_KNOWN_HOSTS/],
] as Array<[Record<string, string | number | undefined>, RegExp]>)("refuses a wrong remote configuration %#", async (over, message) => {
    const { mode, ...vars } = over;
    const { key, hosts } = await keyFiles(typeof mode === "number" ? mode : 0o600);
    const env: Record<string, string | undefined> = {
        ...base,
        SWARM_REPO: "git@github.com:26medias/swarm-core-fixture.git",
        SWARM_GIT_SSH_KEY: key,
        SWARM_GIT_KNOWN_HOSTS: hosts,
        ...vars,
    };
    expect(() => loadConfig(env)).toThrow(message);
});

it("refuses the sandbox mode none with a public hub address; twin: it accepts it on 127.0.0.1", () => {
    expect(() =>
        loadConfig({ ...base, SWARM_CHECK_SANDBOX: "none", SWARM_HUB_URL: "https://hub.example.org" }),
    ).toThrow(/127\.0\.0\.1/);
    expect(loadConfig({ ...base, SWARM_CHECK_SANDBOX: "none" }).sandbox).toBe("none");
});

it("accepts the sandbox mode none on each loopback host, and docker on a public address", () => {
    for (const hubUrl of ["http://127.0.0.1:9000", "http://localhost:9000", "http://[::1]:9000"]) {
        expect(loadConfig({ ...base, SWARM_CHECK_SANDBOX: "none", SWARM_HUB_URL: hubUrl }).sandbox).toBe("none");
    }
    expect(loadConfig({ ...base, SWARM_HUB_URL: "https://hub.example.org" }).sandbox).toBe("docker");
    expect(() => loadConfig({ ...base, SWARM_CHECK_SANDBOX: "none", SWARM_HUB_URL: "not a url" })).toThrow(/SWARM_HUB_URL/);
});

it("puts no secret and no key content into an error message", async () => {
    const { key, hosts } = await keyFiles(0o644, "SECRET-KEY-LINE");
    let message = "";
    try {
        loadConfig({
            ...base,
            SWARM_REPO: "git@github.com:a/b.git",
            SWARM_GIT_SSH_KEY: key,
            SWARM_GIT_KNOWN_HOSTS: hosts,
        });
    } catch (e) {
        message = String(e);
    }
    expect(message).toMatch(/chmod 600/);
    expect(message).not.toContain("SECRET-KEY-LINE");
    expect(message).not.toContain(base.SWARM_SECRET);
});
