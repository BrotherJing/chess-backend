// Shared logic is vendored into this service; both clients keep their own copies.
export { rules, RuleError } from './rules';
export { parseGameConfig, parseMoveInput, InputError } from './contracts';
export { validateNickname } from './nickname';
