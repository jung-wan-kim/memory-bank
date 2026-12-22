export function parseCliArgs(argv, spec) {
    const valueNames = new Set(spec.values ?? []);
    const flagNames = new Set(spec.flags ?? []);
    const out = { values: {}, flags: new Set() };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const eq = a.indexOf('=');
        const name = eq > -1 ? a.slice(0, eq) : a;
        if (valueNames.has(name)) {
            const value = eq > -1 ? a.slice(eq + 1) : argv[++i];
            if (value === undefined || value === '' || (eq === -1 && value.startsWith('--'))) {
                throw new Error(`${name} needs a value`);
            }
            if (name in out.values)
                throw new Error(`${name} given more than once`);
            out.values[name] = value;
        }
        else if (flagNames.has(name) && eq === -1) {
            if (out.flags.has(name))
                throw new Error(`${name} given more than once`);
            out.flags.add(name);
        }
        else {
            throw new Error(`unknown argument: ${a}`);
        }
    }
    return out;
}
/**
 * Fail when an argument that the chosen mode does not use was given. A flag
 * accepted by the parser but ignored by the mode is worse than an unknown one:
 * `--restore FILE --dry-run` used to restore for real.
 */
export function assertOnlyArgs(args, allowed, mode) {
    const ok = new Set(allowed);
    const extra = [...Object.keys(args.values), ...args.flags].filter((n) => !ok.has(n));
    if (extra.length)
        throw new Error(`${extra.join(', ')} cannot be used with ${mode}`);
}
/** A count from an argument or the environment: only digits are one, and it never exceeds `cap`. */
export function boundedCount(raw, fallback, cap) {
    return Math.min(/^\d+$/.test(raw ?? '') ? Number(raw) : fallback, cap);
}
