export function redactDiagnostic(value: string, secret = ''): string {
  let text = secret ? value.split(secret).join('[redacted]') : value;
  return text.replace(/Bearer\s+[^\s"<>]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[\w-]+/g, '[redacted]')
    .replace(/data:image\/[^\s"<>]+/gi, '[image omitted]')
    .replace(/([?&][\w-]+=)[^\s&#"<>]*/g, '$1[redacted]')
    .replace(/[\u0000-\u001f]/g, ' ').slice(0, 800);
}
