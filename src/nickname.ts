import { graphemeSegments } from 'unicode-segmenter/grapheme';
export const nicknameRulesVersion = 'uax29-unicode17-segmenter0.17.3';
export function graphemes(value: string): string[] { return Array.from(graphemeSegments(value), part => part.segment); }
export type NicknameResult = {
    ok: true;
    value: string;
    count: number;
} | {
    ok: false;
    code: 'EMPTY' | 'TOO_LONG' | 'UNSUPPORTED';
    message: string;
};
const messages = {
    unsupported: '昵称包含不支持的字符，请修改后继续',
    empty: '请输入昵称',
    tooLong: '昵称最多12个字符，请缩短后继续',
} as const;
export function validateNickname(raw: string): NicknameResult {
    const unsupported = (): NicknameResult => ({ ok: false, code: 'UNSUPPORTED', message: messages.unsupported });
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b\u2060\ufeff]/u.test(raw))
        return unsupported();
    for (const ch of raw) {
        const cp = ch.codePointAt(0) ?? 0;
        if (cp >= 0xd800 && cp <= 0xdfff)
            return unsupported();
    }
    // Do not strip joiners or variation selectors globally: valid script/emoji contexts survive.
    const chars = Array.from(raw);
    for (let i = 0; i < chars.length; i++) {
        const c = chars[i] ?? '', before = chars[i - 1] ?? '', after = chars[i + 1] ?? '';
        if (c === '\u200d' || c === '\u200c') {
            const script = /[\p{L}\p{M}]/u.test(before) && /[\p{L}\p{M}]/u.test(after);
            const emoji = c === '\u200d' && /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]/u.test(before) && /\p{Extended_Pictographic}/u.test(after);
            if (!script && !emoji)
                return unsupported();
        }
        if (/[\uFE00-\uFE0F]/u.test(c) && (!before || /\p{White_Space}/u.test(before)))
            return unsupported();
    }
    const value = raw.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC');
    if (!value)
        return { ok: false, code: 'EMPTY', message: messages.empty };
    if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(value))
        return unsupported();
    const count = graphemes(value).length;
    return count > 12 ? { ok: false, code: 'TOO_LONG', message: messages.tooLong } : { ok: true, value, count };
}
export function truncateNickname(value: string, maxWidth: number, measure: (s: string) => number): string {
    if (measure(value) <= maxWidth)
        return value;
    let result = '';
    for (const segment of graphemes(value)) {
        if (measure(result + segment + '…') > maxWidth)
            break;
        result += segment;
    }
    return result + '…';
}
