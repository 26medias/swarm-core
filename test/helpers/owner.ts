import type { UnitSpec } from "../../src/units";

/** The input form of one unit for `owner_post_units`: the keys of `unit.toml`, and the bundle files as UTF-8 text. */
export function unitArg(spec: UnitSpec, bundle: { name: string; content: Buffer }[]): Record<string, unknown> {
    return {
        id: spec.id,
        kind: spec.kind,
        title: spec.title,
        statement: spec.statement,
        interface: spec.interface,
        area: spec.area,
        scope_write: spec.scopeWrite,
        check: spec.check,
        expect_on_base: spec.expectOnBase,
        level: spec.level,
        parallel: spec.parallel,
        deps: spec.deps,
        time_cap_s: spec.timeCapS,
        bundle: bundle.map((file) => ({ name: file.name, content: file.content.toString("utf8") })),
    };
}
