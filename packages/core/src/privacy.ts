const secretPatterns: Array<[RegExp, string]> = [
  [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
  [/\b(sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED AWS ACCESS KEY]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED JWT]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@'],
  [/\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"']+/gi, '$1[REDACTED]'],
  [/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*\s*[=:]\s*)[^\s#]+/g, '$1[REDACTED]'],
  [/("(?:api[_-]?key|token|secret|password|credential)"\s*:\s*")[^"]+("?)/gi, '$1[REDACTED]$2'],
];

export function redactSensitiveText(value: string, maxCharacters = 20_000): string {
  let redacted = value;
  for (const [pattern, replacement] of secretPatterns) redacted = redacted.replace(pattern, replacement);
  if (redacted.length <= maxCharacters) return redacted;
  const half = Math.floor((maxCharacters - 80) / 2);
  return `${redacted.slice(0, half)}\n...[handoff truncated ${redacted.length - half * 2} characters]...\n${redacted.slice(-half)}`;
}

export function isSensitivePath(value: string): boolean {
  const normalized = value.replaceAll('\\', '/').toLowerCase();
  return /(^|\/)(\.env(?:\.|$)|id_(?:rsa|ed25519)$|credentials?(?:\.|$)|secrets?(?:\.|$))/.test(normalized);
}
