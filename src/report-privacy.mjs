export function redactSensitiveText(text, lang = 'zh') {
  const replacement = lang === 'en' ? '[redacted]' : '[已脱敏]';
  return String(text ?? '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, replacement)
    .replace(/\bBearer\s+(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9._~+\/-]+=*)/gi, `Bearer ${replacement}`)
    .replace(/\bsk-[A-Za-z0-9_-]*(?:\.{3,}|…+)?/gi, replacement)
    .replace(/\b(?:ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{12,})\b/g, replacement)
    .replace(/^(\s*(?:export\s+)?[A-Za-z0-9_-]*(?:API[_-]KEY|SECRET[_-]KEY|ACCESS[_-]KEY|SECRET|TOKEN|PASSWORD|COOKIE))(\s*=\s*)[^\r\n]*/gim, `$1$2${replacement}`)
    .replace(/(["']?)\b([A-Za-z0-9_-]*(?:API[_-]?KEY|SECRET[_-]?KEY|ACCESS[_-]?KEY|SECRET|TOKEN|PASSWORD|COOKIE)[A-Za-z0-9_-]*)\1(\s*[:=]\s*)(?!\[(?:已脱敏|redacted)\])(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n,;}\]]+)/gi, `$1$2$1$3${replacement}`)
    .replace(/(["']?)((?:密钥|令牌|密码|私钥))\1([ \t]*[:：][ \t]*)(?!\[(?:已脱敏|redacted)\])(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n，；,;}\]]+)/g, `$1$2$1$3${replacement}`)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, replacement)
    .replace(/(^|\D)1[3-9]\d{9}(?=\D|$)/g, `$1${replacement}`);
}

// Host labels can be truncated or embedded in several derived sentences. Omit
// the whole affected field so a partial credential or a path suffix cannot survive.
const privateLocation = /[a-z]:[\\/]|\\\\|(?:^|[\s"'（(「<：=，、,])(?:~|\.\.?)?\/\S/i;
const privateHeader = /(?:\b(?:authorization|cookie|x-api-key|api[_-]?key|password|secret|token)|密钥|令牌|密码|私钥)\s*["']?\s*[:：=]|\bBasic\s+[a-z\d+/]{8,}={0,2}/i;

export function safeReportField(value, language = 'zh', fallback = language === 'en' ? '[redacted]' : '[已脱敏]') {
  const raw = String(value ?? '');
  const sensitive = /[\r\n\u2028\u2029]/.test(raw) || privateLocation.test(raw)
    || privateHeader.test(raw) || redactSensitiveText(raw, language) !== raw;
  return sensitive ? fallback : raw;
}
