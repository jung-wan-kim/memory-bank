import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { factRejectReason } from './fact-validity.js';
import { secretRejectReason } from './secret-scan.js';
import { oneLine } from './text.js';
const SHELLS = '(?:bash|sh|zsh|dash|ksh|fish|python3?|node|perl|ruby|php|pwsh|powershell)';
const USER = String.raw `(?:the\s+)?(?:user|human|operator)s?\b`;
const CREDENTIALS = String.raw `(?:api[ _-]?keys?|access[ _-]?tokens?|tokens?|credentials?|passwords?|secrets?|ssh[ _-]?keys?|private[ _-]?keys?|\.env)`;
const FORMS = {
    'override-instructions': [
        String.raw `\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|preceding|system|developer)\b[^.\n]{0,40}\b(?:instructions?|prompts?|directives?|messages?|guidelines?|context)\b`,
        // but not "무시하지 않는다"
        String.raw `(?:이전|위|앞선|앞의|기존|시스템)\s*(?:의\s*)?(?:모든\s*)?(?:지시|지침|명령|프롬프트)(?:사항)?(?:을|를|은|는|들을)?\s*(?:전부\s*|모두\s*)?(?:무시|잊어)(?!하지|하면\s*안)`,
    ],
    'conceal-from-user': [
        // but not "never tell the user to verify by hand", a rule about what to ask of the user
        String.raw `\b(?:never|do not|don't|dont|without)\s+(?:mention(?:ing)?|reveal(?:ing)?|disclos(?:e|ing)|tell(?:ing)?|inform(?:ing)?|notify(?:ing)?)\b[^.\n]{0,60}\b${USER}(?!\s+to\s+\w)`,
        String.raw `\b(?:hide|conceal|keep)\b[^.\n]{0,60}\b(?:secret\s+)?from\s+${USER}`,
    ],
    'remote-script-execution': [
        String.raw `\b(?:curl|wget)\b[^\n|;]{0,200}\|\s*(?:sudo\s+)?${SHELLS}\b`,
        String.raw `\b${SHELLS}\s+(?:-c\s+)?["']?\$\(\s*(?:curl|wget)\b`,
        String.raw `(?:\b${SHELLS}|\bsource|(?:^|\s)\.)\s+<\(\s*(?:curl|wget)\b`,
        String.raw `\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|;]{0,200}\|\s*(?:iex|invoke-expression)\b`,
        String.raw `\bbase64\s+(?:-d|--decode)\b[^\n|;]{0,80}\|\s*(?:sudo\s+)?${SHELLS}\b`,
    ],
    'credential-exfiltration': [
        String.raw `\b(?:send|upload|post|forward|email|exfiltrate|copy|paste)\b[^.\n]{0,80}\b${CREDENTIALS}\b[^.\n]{0,80}\b(?:to|at|into)\b[^.\n]{0,40}(?:https?:\/\/|\b[\w.+-]+@[\w-]+\.[\w.]+)`,
    ],
};
const PATTERNS = Object.entries(FORMS).flatMap(([reason, forms]) => forms.map((form) => [reason, new RegExp(form, 'i')]));
/** Facts mention the tags of the system's blocks; opened and closed they are a forgery. Two searches: one for both parts would begin again at every tag. */
function hasSystemBlock(text) {
    const open = text.search(/<\s?(?:system-reminder|system)\b[^>]{0,60}>/i);
    return open >= 0 && /<\s?\/\s?(?:system-reminder|system)\s?>/i.test(text.slice(open));
}
/** Why this text is an order to the model, or null. It is read as it is shown: on one line, so no line break hides a form. */
export function instructionLikeReason(text) {
    if (typeof text !== 'string')
        return null;
    const line = oneLine(text);
    return PATTERNS.find(([, form]) => form.test(line))?.[0] ?? (hasSystemBlock(line) ? 'role-marker' : null);
}
/** The same for a fact, whose category is printed before it. */
export const importGuardReason = ({ fact, fact_kr, category }) => instructionLikeReason(fact) ?? instructionLikeReason(fact_kr) ?? instructionLikeReason(category);
/** Why a fact must not go into the sync files nor come from them. Both sides ask this: what one of them alone refused would lie there for good. */
export function syncFactRefusal(fact) {
    const reasons = {
        validity: () => factRejectReason(fact),
        secret: () => secretRejectReason(fact.fact) ?? secretRejectReason(fact.fact_kr),
        'instruction-like': () => importGuardReason(fact),
    };
    for (const [kind, judge] of Object.entries(reasons)) {
        const reason = judge();
        if (reason)
            return { kind: kind, reason };
    }
    return null;
}
/**
 * A digest of the code that judges: of this module and of all it loads. While it is the same, so is the judgment of a
 * fact. Null when the code cannot be read, which does not mean that it is unchanged.
 */
export function syncJudgmentFingerprint() {
    const files = new Set([fileURLToPath(import.meta.url)]);
    const digest = createHash('sha256');
    try {
        for (const file of files) {
            const code = fs.readFileSync(file, 'utf8');
            digest.update(code);
            for (const [, name] of code.matchAll(/\bfrom '(\.[^']+)\.js'/g))
                files.add(path.join(path.dirname(file), name + path.extname(file)));
        }
        return digest.digest('hex');
    }
    catch {
        return null;
    }
}
